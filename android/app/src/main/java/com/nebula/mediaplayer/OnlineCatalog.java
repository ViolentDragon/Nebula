package com.nebula.mediaplayer;

import android.content.Context;
import android.net.Uri;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class OnlineCatalog {
    private static final Pattern EPISODE = Pattern.compile("(?i)^s(\\d{1,3})e(\\d{1,4})(?!\\d)|^(?:第\\s*|ep\\s*)?(\\d{1,4})(?=\\s*(?:[集话話期]|$))");
    private static final Pattern VIDEO = Pattern.compile("(?i)\\.(?:m3u8|mp4|m4v|mov|webm|mkv|ts|mpd)$");
    private final List<Provider> providers = new ArrayList<>();

    static final class Provider {
        final String id, name, api;
        final boolean anime;
        Provider(JSONObject value) throws Exception {
            id = value.getString("id"); name = value.getString("name");
            api = value.getString("url"); anime = value.optBoolean("anime");
        }
    }

    static final class Hit {
        final Provider provider;
        final JSONObject record;
        final String id, title, section, remark;
        final int year;
        Hit(Provider provider, JSONObject record) {
            this.provider = provider; this.record = record;
            id = record.optString("vod_id", "");
            title = text(record, "vod_name", 200);
            remark = text(record, "vod_remarks", 80);
            year = record.optInt("vod_year", -1);
            section = section(provider, record);
        }
    }

    static final class Episode {
        final int season, episode, idSeason;
        final Set<String> urls = new LinkedHashSet<>();
        Episode(int season, int episode, int idSeason) {
            this.season = season; this.episode = episode; this.idSeason = idSeason;
        }
    }

    static final class Route {
        final String name, url;
        final boolean verifiedEdition;
        Route(String name, String url, boolean verifiedEdition) {
            this.name = name; this.url = url; this.verifiedEdition = verifiedEdition;
        }
    }

    static final class Results {
        final List<Hit> hits = new ArrayList<>();
        int unavailable;
    }

    OnlineCatalog(Context context) {
        try (InputStream input = context.getAssets().open("vod-sources.json")) {
            JSONArray data = new JSONArray(new String(SyncClient.read(input, 12000), StandardCharsets.UTF_8));
            for (int i = 0; i < data.length(); i++) providers.add(new Provider(data.getJSONObject(i)));
        } catch (Exception e) {
            android.util.Log.e("Nebula", "Unable to load built-in online sources", e);
        }
    }

    Results search(String query) throws Exception {
        String key = MediaNames.key(query);
        if (key.isEmpty() || query.length() > 100) throw new IOException("请输入 1 到 100 个字符的片名");
        Results results = new Results();
        for (List<Hit> hits : all(query)) {
            if (hits == null) { results.unavailable++; continue; }
            int count = 0;
            for (Hit hit : hits) {
                String alias = MediaNames.key(hit.title + text(hit.record, "vod_sub", 200));
                if (alias.contains(key) && ++count <= 15) results.hits.add(hit);
            }
        }
        Collections.sort(results.hits, (a, b) -> Boolean.compare(
                MediaNames.key(b.title).equals(key), MediaNames.key(a.title).equals(key)));
        return results;
    }

    Hit detail(Hit hit) throws Exception {
        try {
            for (Hit detail : read(hit.provider, "ids", hit.id)) {
                if (detail.id.equals(hit.id) && !episodes(detail).isEmpty()) return detail;
            }
        } catch (IOException e) {
            if (episodes(hit).isEmpty()) throw e;
        }
        if (episodes(hit).isEmpty()) throw new IOException("该片源暂无可播放的视频");
        return hit;
    }

    private List<List<Hit>> all(String query) throws InterruptedException {
        if (providers.isEmpty()) return Collections.emptyList();
        ExecutorService pool = Executors.newFixedThreadPool(providers.size());
        try {
            List<Callable<List<Hit>>> requests = new ArrayList<>();
            for (Provider provider : providers) requests.add(() -> read(provider, "wd", query));
            List<List<Hit>> results = new ArrayList<>();
            for (Future<List<Hit>> future : pool.invokeAll(requests, 7, TimeUnit.SECONDS)) {
                try { results.add(future.get()); }
                catch (java.util.concurrent.ExecutionException | java.util.concurrent.CancellationException ignored) {
                    results.add(null);
                }
            }
            return results;
        } finally { pool.shutdownNow(); }
    }

    private static List<Hit> read(Provider provider, String filter, String query) throws Exception {
        String address = Uri.parse(provider.api).buildUpon().appendQueryParameter("ac", "videolist")
                .appendQueryParameter(filter, query).build().toString();
        List<Hit> hits = new ArrayList<>();
        JSONArray records = new JSONObject(new String(download(address, 4 * 1024 * 1024), StandardCharsets.UTF_8))
                .getJSONArray("list");
        for (int i = 0; i < records.length(); i++) {
            JSONObject record = records.optJSONObject(i);
            if (record == null) continue;
            Hit hit = new Hit(provider, record);
            if (hit.id.matches("\\d{1,16}") && !hit.title.isEmpty() && record.has("vod_play_url")) hits.add(hit);
        }
        return hits;
    }

    List<Route> routes(JSONObject item) throws InterruptedException {
        List<Route> choices = new ArrayList<>();
        Set<String> used = new LinkedHashSet<>();
        used.add(item.optString("onlineUrl"));
        JSONArray alternatives = item.optJSONArray("vodAlternatives");
        if (alternatives != null) for (int i = 0; i < alternatives.length(); i++) {
            String url = alternatives.optString(i);
            if (mediaUrl(url) && used.add(url)) choices.add(new Route(item.optString("vodName") + " · 备用", url, true));
        }
        String title = item.optString("vodTitle", item.optString("title"));
        int year = item.optInt("year", -1);
        for (List<Hit> records : all(title)) {
            if (records == null) continue;
            Hit match = null;
            Episode matchEpisode = null;
            for (Hit record : records) {
                if (record.provider.id.equals(item.optString("vodSource")) ||
                        !MediaNames.key(record.title).equals(MediaNames.key(title)) ||
                        !record.section.equals(item.optString("section")) ||
                        (year > 0 && record.year > 0 && year != record.year)) continue;
                Episode episode = episodes(record).get(item.optInt("season", -1) + ":" + item.optInt("episode", -1));
                if (episode == null) continue;
                if (match != null) { match = null; break; }
                match = record; matchEpisode = episode;
            }
            if (match != null && matchEpisode != null) {
                for (String url : matchEpisode.urls) {
                    if (used.add(url)) choices.add(new Route(match.provider.name, url, year > 0 && match.year == year));
                }
            }
        }
        return choices;
    }

    static Map<String, Episode> episodes(Hit hit) {
        Map<String, Episode> episodes = new LinkedHashMap<>();
        int namedSeason = MediaNames.onlineSeason(hit.title);
        int titleSeason = namedSeason < 0 ? 1 : namedSeason;
        String[] lines = hit.record.optString("vod_play_url").split("\\$\\$\\$");
        List<String[]> split = new ArrayList<>();
        for (String line : lines) split.add(line.split("#"));
        boolean numbered = false;
        for (String[] line : split) for (String part : line) {
            int at = part.indexOf('$');
            if (at >= 0 && EPISODE.matcher(part.substring(0, at).trim()).find()) numbered = true;
        }
        for (String[] line : split) {
            for (int index = 0; index < line.length; index++) {
                String part = line[index];
                int at = part.indexOf('$');
                String label = at < 0 ? "" : part.substring(0, at).trim();
                String url = part.substring(at + 1).trim();
                if (!mediaUrl(url) || label.matches("(?i).*(预告|預告|花絮|trailer).*")) continue;
                int season = -1, episode = -1, idSeason = -1;
                if (!hit.section.equals("movie") && (numbered || line.length > 1)) {
                    Matcher marker = EPISODE.matcher(label);
                    if (marker.find()) {
                        idSeason = marker.group(1) == null ? 1 : Integer.parseInt(marker.group(1));
                        season = marker.group(1) == null ? titleSeason : idSeason;
                        episode = Integer.parseInt(marker.group(2) == null ? marker.group(3) : marker.group(2));
                    } else if (!numbered) {
                        idSeason = 1;
                        season = titleSeason;
                        episode = index + 1;
                    }
                    if (episode < 0) continue;
                }
                String key = season + ":" + episode;
                Episode entry = episodes.get(key);
                if (entry == null) { entry = new Episode(season, episode, idSeason); episodes.put(key, entry); }
                entry.urls.add(url);
            }
        }
        return episodes;
    }

    static byte[] download(String address, int limit) throws IOException {
        if (!https(address)) throw new IOException("在线地址无效");
        HttpURLConnection connection = (HttpURLConnection) new URL(address).openConnection();
        connection.setConnectTimeout(4200);
        connection.setReadTimeout(4800);
        connection.setInstanceFollowRedirects(false);
        try (InputStream input = connection.getInputStream()) {
            return SyncClient.read(input, limit);
        } finally { connection.disconnect(); }
    }

    static boolean https(String address) {
        try {
            Uri uri = Uri.parse(address);
            String host = uri.getHost();
            if (!"https".equals(uri.getScheme()) || uri.getUserInfo() != null || host == null || address.length() > 4096) return false;
            host = host.toLowerCase(Locale.ROOT).replaceAll("\\.$", "");
            return host.contains(".") && !host.contains(":") && !host.matches("[\\d.]+") &&
                    !host.matches(".*\\.(localhost|local|internal|test)$");
        } catch (RuntimeException invalid) { return false; }
    }

    private static boolean mediaUrl(String address) {
        String path = Uri.parse(address).getPath();
        return https(address) && path != null && VIDEO.matcher(path).find();
    }

    static String text(JSONObject value, String key, int limit) {
        String text = value.optString(key, "").replaceAll("<[^>]*>", " ").replaceAll("\\s+", " ").trim();
        return text.substring(0, Math.min(text.length(), limit));
    }

    private static String section(Provider provider, JSONObject data) {
        String label = data.optString("type_name") + " " + data.optString("vod_class");
        if (label.matches("(?i).*(动漫|動畫|动画|番剧|ANIME).*")) return "anime";
        if (label.matches("(?i).*(电影|電影|MOVIE).*")) return "movie";
        if (label.matches("(?i).*(剧|劇|綜藝|综艺|TV).*")) return "tv";
        if (provider.anime) return "anime";
        return data.optString("vod_play_url").contains("#") ? "tv" : "movie";
    }
}

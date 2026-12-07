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

final class PhoneMetadata {
    private static final String BASE = "https://api.themoviedb.org/3";
    private final PairingStore credentials;

    PhoneMetadata(Context context) { credentials = new PairingStore(context, "tmdb-credential"); }
    String credential() throws Exception { return credentials.read(); }
    void configure(String value) throws Exception {
        String token = value.trim().replaceFirst("(?i)^Bearer\\s+", "");
        if (token.isEmpty()) { credentials.clear(); return; }
        if (token.length() > 4096 || !token.matches("(?i)[a-f0-9]{32}|[\\w-]+\\.[\\w-]+\\.[\\w-]+")) {
            throw new IOException("请输入 TMDB 读取访问令牌或 v3 API Key");
        }
        if (!fetch(token, Uri.parse(BASE + "/configuration").buildUpon()).has("images")) {
            throw new IOException("无法验证 TMDB 凭据");
        }
        credentials.write(token);
    }

    JSONObject lookup(String token, JSONObject item) throws Exception {
        String title = item.optString("vodTitle", item.optString("title"));
        String key = MediaNames.key(title);
        if (key.isEmpty()) return null;
        boolean movie = "movie".equals(item.optString("section"));
        String path = movie ? "/search/movie" : "/search/tv";
        String name = movie ? "title" : "name";
        int year = item.optInt("year", -1);
        for (String language : new String[]{"zh-CN", "zh-TW", "en-US"}) {
            Uri.Builder uri = Uri.parse(BASE + path).buildUpon().appendQueryParameter("query", title)
                    .appendQueryParameter("include_adult", "false").appendQueryParameter("language", language);
            if (year > 0) uri.appendQueryParameter(movie ? "primary_release_year" : "first_air_date_year", String.valueOf(year));
            JSONArray results = fetch(token, uri).getJSONArray("results");
            JSONObject match = null;
            for (int i = 0; i < results.length(); i++) {
                JSONObject row = results.optJSONObject(i);
                if (row == null || row.optInt("id") <= 0) continue;
                String date = row.optString(movie ? "release_date" : "first_air_date");
                if (year > 0 && !date.startsWith(year + "-")) continue;
                if (!key.equals(MediaNames.key(row.optString(name))) &&
                        !key.equals(MediaNames.key(row.optString("original_" + name)))) continue;
                if (match != null && match.optInt("id") != row.optInt("id")) return null;
                match = row;
            }
            if (match == null) continue;
            JSONObject metadata = new JSONObject();
            String poster = match.optString("poster_path");
            if (poster.matches("(?i)/[a-z0-9_\\-]+\\.(jpg|jpeg|png|webp)")) {
                metadata.put("poster", "https://image.tmdb.org/t/p/w500" + poster);
            }
            String overview = OnlineCatalog.text(match, "overview", 1600);
            if (!overview.isEmpty()) metadata.put("overview", overview);
            double rating = match.optDouble("vote_average");
            if (match.optInt("vote_count") > 0 && rating >= 0 && rating <= 10) metadata.put("rating", rating);
            return metadata;
        }
        return null;
    }

    static void apply(JSONObject item, JSONObject values) throws Exception {
        if (values == null) return;
        for (String key : new String[]{"poster", "overview", "rating"}) {
            if (!values.isNull(key)) item.put(key, values.get(key));
        }
    }

    private static JSONObject fetch(String token, Uri.Builder uri) throws Exception {
        boolean apiKey = token.matches("(?i)[a-f0-9]{32}");
        if (apiKey) uri.appendQueryParameter("api_key", token);
        HttpURLConnection server = (HttpURLConnection) new URL(uri.build().toString()).openConnection();
        server.setInstanceFollowRedirects(false);
        server.setConnectTimeout(5000);
        server.setReadTimeout(5000);
        server.setRequestProperty("Accept", "application/json");
        if (!apiKey) server.setRequestProperty("Authorization", "Bearer " + token);
        try {
            int status = server.getResponseCode();
            if (status == 401 || status == 403) throw new IOException("TMDB 凭据无效");
            if (status == 429) throw new IOException("TMDB 请求过于频繁，请稍后重试");
            if (status != 200) throw new IOException("暂时无法读取 TMDB 资料");
            try (InputStream input = server.getInputStream()) {
                return new JSONObject(new String(SyncClient.read(input, 2_000_000), StandardCharsets.UTF_8));
            }
        } catch (java.net.SocketTimeoutException error) {
            throw new IOException("连接 TMDB 超时");
        } finally { server.disconnect(); }
    }
}

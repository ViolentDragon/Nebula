package com.nebula.mediaplayer;

import java.text.Normalizer;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class MediaNames {
    static final String[] GENRES = {"剧情","古装","武侠","悬疑","犯罪","喜剧","爱情","动作","科幻","奇幻","恐怖","战争","历史","动画","纪录片","综艺"};
    private static final Set<String> VIDEO = new HashSet<>(Arrays.asList(
            "mp4","mkv","mov","m4v","webm","avi","m2ts","ts","wmv","flv","mpg","mpeg","vob","rmvb","3gp"));
    private static final Pattern EN = Pattern.compile("(?i)(?:^|[\\s._\\-])(?:s(\\d{1,2})[\\s._-]*)?e(?:p)?(\\d{1,4})(?:[\\s._-]*e(\\d{1,4}))?(?=$|[^0-9])");
    private static final Pattern CN = Pattern.compile("第\\s*([0-9零〇一二两三四五六七八九十百]+)\\s*[集话話]");
    private static final Pattern NUM = Pattern.compile("^(\\d{1,4})(?=\\s|[._\\-]|$)");
    private static final Pattern SEASON = Pattern.compile("(?i)第\\s*([0-9零〇一二两三四五六七八九十百]+)\\s*[季部]|(?:^|[\\s._-])s(?:eason\\s*)?(\\d{1,2})(?=$|[^0-9])");
    private static final Pattern YEAR = Pattern.compile("(?<!\\d)(19\\d{2}|20\\d{2})(?!\\d)");
    private static final Pattern QUALITY = Pattern.compile("(?i)(?:^|[\\s._\\[\\(\\-])(?:\\d{3,4}p|4k|web[-. ]?(?:dl|rip)|blu[-. ]?ray|bd[-. ]?rip|hdr|hevc|x26[45]|remux|hdtv)\\b");
    private static final Pattern ANIME = Pattern.compile("(?i)动漫|动画|動畫|番剧|番劇|anime|bangumi");
    private static final Pattern GROUP = Pattern.compile("^\\s*(?:\\[[^\\]]+]|【[^】]+】)\\s*");
    private static final Pattern GENERIC = Pattern.compile("(?i)^(tv|series|movies?|films?|videos?|media|anime|剧集|电视剧|電視劇|电影|電影|动漫|动画|视频资源|资源库|合集|阿里云盘|资源库|备份盘)$");

    final String title, section, seriesKey, workKey;
    final int year, season, episode, episodeEnd;

    private MediaNames(String title, String section, String seriesKey, String workKey, int year, int season, int episode, int episodeEnd) {
        this.title=title; this.section=section; this.seriesKey=seriesKey; this.workKey=workKey;
        this.year=year; this.season=season; this.episode=episode; this.episodeEnd=episodeEnd;
    }

    static int onlineSeason(String title) {
        Matcher marker = SEASON.matcher(Normalizer.normalize(title, Normalizer.Form.NFKC));
        if (!marker.find()) return -1;
        return marker.group(1) == null ? Integer.parseInt(marker.group(2)) : chineseNumber(marker.group(1));
    }

    static MediaNames online(OnlineCatalog.Hit hit, OnlineCatalog.Episode episode) {
        String series = episode.episode >= 0 ? hit.section + ":" + key(hit.title) : null;
        String work = series == null ? hit.section + ":" + key(hit.title) + "#" + hit.year : series;
        return new MediaNames(hit.title, hit.section, series, work, hit.year, episode.season, episode.episode, -1);
    }

    static boolean video(String name) {
        int dot=name.lastIndexOf('.');
        return dot>=0 && VIDEO.contains(name.substring(dot+1).toLowerCase(Locale.ROOT));
    }

    static String key(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT).replaceAll("[^\\p{L}\\p{N}]+", "");
    }

    static MediaNames parse(String name, String folders) {
        String stem = name.substring(0, name.lastIndexOf('.'));
        Matcher e = EN.matcher(stem);
        Matcher cn = CN.matcher(stem);
        Matcher number = NUM.matcher(stem);
        int season = -1, episode = -1, episodeEnd = -1;
        String head = stem;
        if (e.find()) {
            episode = Integer.parseInt(e.group(2));
            if (e.group(1) != null) season = Integer.parseInt(e.group(1));
            if (e.group(3) != null) episodeEnd = Integer.parseInt(e.group(3));
            head = stem.substring(0, e.start());
        } else if (cn.find()) {
            episode = chineseNumber(cn.group(1));
            head = stem.substring(0, cn.start());
        }
        int folderSeason = -1;
        String folderTitle = "";
        String[] components = folders.split("/");
        for (int i=components.length-1;i>=0;i--) {
            String folder=components[i].trim();
            Matcher marker = SEASON.matcher(folder);
            if (marker.find()) {
                if (folderSeason < 0) folderSeason = marker.group(1)!=null ? chineseNumber(marker.group(1)) : Integer.parseInt(marker.group(2));
                folder=folder.substring(0,marker.start()).trim();
            }
            if (!folder.isEmpty() && !GENERIC.matcher(folder).matches()) {
                folderTitle=folder;
                break;
            }
        }
        if (episode < 0 && folderSeason >= 0 && number.find()) {
            episode=Integer.parseInt(number.group(1));
            head="";
        }
        if (episode >= 0 && season < 0) season=folderSeason>=0 ? folderSeason : 1;
        Matcher namedSeason = SEASON.matcher(head);
        if (episode >= 0 && namedSeason.find()) {
            season = namedSeason.group(1)!=null ? chineseNumber(namedSeason.group(1)) : Integer.parseInt(namedSeason.group(2));
            head=head.substring(0,namedSeason.start()).trim();
        }
        if (head.trim().isEmpty()) head=folderTitle.isEmpty() ? stem : folderTitle;
        Matcher quality = QUALITY.matcher(head);
        if (quality.find()) head=head.substring(0,quality.start());
        Matcher y=YEAR.matcher(head);
        int year=-1;
        if (y.find() && y.start()>0) {
            year=Integer.parseInt(y.group(1));
            head=head.substring(0,y.start());
        }
        if (episode < 0 && year < 0) {
            Matcher folderYear = YEAR.matcher(folderTitle);
            if (folderYear.find() && folderYear.start() > 0) year = Integer.parseInt(folderYear.group(1));
        }
        String title=GROUP.matcher(head).replaceFirst("").replaceAll("[._]+"," ").replaceAll("[\\s\\-\\[(（]+$","").trim();
        if (title.isEmpty()) title=stem;
        String section=ANIME.matcher(folders).find() ? "anime" : (episode>=0 ? "tv" : "movie");
        String series=episode>=0 ? section+":"+key(title) : null;
        String work=series!=null?series:section+":"+key(title)+"#"+year;
        return new MediaNames(title,section,series,work,year,season,episode,episodeEnd>episode?episodeEnd:-1);
    }

    static int quality(String name) {
        String low=name.toLowerCase(Locale.ROOT);
        if (low.contains("2160p")||low.contains("4k"))return 4;
        if (low.contains("1080p"))return 3;
        if (low.contains("720p"))return 2;
        return 1;
    }

    static int chineseNumber(String value) {
        if (value.matches("\\d+")) return Integer.parseInt(value);
        final String units="零一二三四五六七八九";
        int total=0, digit=0;
        for (int i=0;i<value.length();i++) {
            char c=value.charAt(i);
            if(c=='十'||c=='百') {
                total+=Math.max(1,digit)*(c=='十'?10:100);
                digit=0;
            } else {
                int found=c=='两'?2:units.indexOf(c);
                if(found<0&&c!='〇')return -1;
                digit=Math.max(0,found);
            }
        }
        return total+digit;
    }
}

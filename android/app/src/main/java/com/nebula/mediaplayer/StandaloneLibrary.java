package com.nebula.mediaplayer;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.graphics.Bitmap;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

final class StandaloneLibrary extends SQLiteOpenHelper implements LibraryClient {
    interface OnScan { void update(int folders,int videos,String path); }
    final AliyunCloud cloud;
    final OnlineCatalog online;
    final PhoneMetadata metadata;
    private final SharedPreferences preferences;
    private final Context context;

    StandaloneLibrary(Context context) {
        super(context.getApplicationContext(),"nebula-mobile.db",null,2);
        this.context=context.getApplicationContext();
        preferences=this.context.getSharedPreferences("mobile-library",Context.MODE_PRIVATE);
        cloud=new AliyunCloud(this.context);
        online=new OnlineCatalog(this.context);
        metadata=new PhoneMetadata(this.context);
    }

    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE media(id TEXT PRIMARY KEY,type TEXT NOT NULL,work TEXT NOT NULL,section TEXT NOT NULL,search TEXT NOT NULL,genres TEXT NOT NULL,season INTEGER NOT NULL,episode INTEGER NOT NULL,quality INTEGER NOT NULL,updated INTEGER NOT NULL,data TEXT NOT NULL)");
        db.execSQL("CREATE INDEX media_work ON media(work, season, episode, quality)");
        db.execSQL("CREATE INDEX media_section ON media(section,updated)");
        db.execSQL("CREATE TABLE progress(id TEXT PRIMARY KEY,position REAL NOT NULL,duration REAL NOT NULL,finished INTEGER NOT NULL,updated INTEGER NOT NULL)");
        createMetadataTable(db);
    }

    @Override public void onUpgrade(SQLiteDatabase db,int previous,int latest) {
        if (previous < 2) createMetadataTable(db);
    }

    private static void createMetadataTable(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE tmdb_media(work TEXT PRIMARY KEY,data TEXT,checked INTEGER NOT NULL)");
    }

    List<AliyunCloud.Folder> roots() throws Exception {
        JSONArray data=new JSONArray(preferences.getString("aliyun-roots","[]"));
        List<AliyunCloud.Folder> roots=new ArrayList<>();
        for(int i=0;i<data.length();i++)roots.add(AliyunCloud.Folder.from(data.getJSONObject(i)));
        return roots;
    }

    void registerAccount() {
        String id=cloud.identity();
        if(id.equals(preferences.getString("aliyun-account","")))return;
        getWritableDatabase().delete("media","type = ?",new String[]{"aliyun"});
        preferences.edit().putString("aliyun-account",id).remove("aliyun-roots").apply();
    }

    void disconnect() {
        cloud.disconnect();
        getWritableDatabase().delete("media","type = ?",new String[]{"aliyun"});
        preferences.edit().remove("aliyun-account").remove("aliyun-roots").apply();
    }

    private JSONObject item(String id) throws Exception {
        try(Cursor rows=getReadableDatabase().rawQuery("SELECT data FROM media WHERE id = ?",new String[]{id})){
            if(rows.moveToFirst())return new JSONObject(rows.getString(0));
        }
        return null;
    }

    private static String queryValue(Uri uri,String key) {
        String value=uri.getQueryParameter(key);
        return value==null?"":value;
    }

    @Override public JSONObject get(String path) throws Exception {
        Uri route=Uri.parse(path);
        switch(route.getPath()) {
            case "/v1/info":
                JSONArray genres=new JSONArray();
                for(String genre:MediaNames.GENRES)genres.put(genre);
                return new JSONObject().put("genres",genres);
            case "/v1/catalog":
                return catalog(queryValue(route,"section"),queryValue(route,"search"),queryValue(route,"genre"),queryValue(route,"offset"));
            case "/v1/series": {
                List<JSONObject> rows=episodes(queryValue(route,"key"));
                if(rows.isEmpty())throw new IOException("这部剧已经移出手机影库");
                JSONArray episodes=new JSONArray();
                for(JSONObject row:rows)episodes.put(row);
                return new JSONObject().put("summary",work(rows)).put("items",episodes);
            }
            case "/v1/continue":
                return recent();
            case "/v1/play": {
                JSONObject media=item(queryValue(route,"id"));
                if(media==null)throw new IOException("该文件已经移出手机影库");
                JSONObject target=media.has("onlineUrl") ? new JSONObject().put("url",media.getString("onlineUrl")) : media.has("uri")
                        ? new JSONObject().put("url",media.getString("uri"))
                        : cloud.play(media.getString("drive"),media.getString("file"),queryValue(route,"preview").equals("1"));
                double position=0;
                try(Cursor rows=getReadableDatabase().rawQuery("SELECT position FROM progress WHERE id=? AND finished=0",
                        new String[]{media.getString("id")})){
                    if(rows.moveToFirst()&&rows.getDouble(0)>5)position=rows.getDouble(0);
                }
                return target.put("position",position);
            }
            default: throw new IOException("手机影库不支持此操作");
        }
    }

    @Override public JSONObject post(String path,JSONObject body)throws Exception {
        if(!path.equals("/v1/progress"))throw new IOException("手机影库不支持此操作");
        String id=body.getString("id");
        double position=body.getDouble("position"),duration=body.getDouble("duration");
        if(Double.isNaN(position)||Double.isInfinite(position)||Double.isNaN(duration)||Double.isInfinite(duration)
                ||duration<=0||position<0||item(id)==null)return new JSONObject();
        boolean finished=body.optBoolean("finished")||position/duration>0.95;
        if(position<1&&!finished)return new JSONObject();
        ContentValues row=new ContentValues();
        row.put("id",id);
        row.put("position",Math.min(position,duration));
        row.put("duration",duration);
        row.put("finished",finished?1:0);
        row.put("updated",System.currentTimeMillis());
        getWritableDatabase().insertWithOnConflict("progress",null,row,SQLiteDatabase.CONFLICT_REPLACE);
        return new JSONObject().put("saved",true);
    }

    private JSONObject catalog(String section,String rawSearch,String genre,String index)throws Exception {
        List<String> args=new ArrayList<>();
        String where="1=1";
        if(!section.isEmpty()){where+=" AND section=?";args.add(section);}
        if(!genre.isEmpty()){where+=" AND instr(genres,?)>0";args.add("|"+genre+"|");}
        String search=MediaNames.key(rawSearch);
        if(!search.isEmpty()){where+=" AND instr(search,?)>0";args.add(search);}
        int total;
        try(Cursor count=getReadableDatabase().rawQuery("SELECT count(DISTINCT work) FROM media WHERE "+where,args.toArray(new String[0]))){
            count.moveToFirst(); total=count.getInt(0);
        }
        int offset=0;
        try{offset=Math.max(0,Integer.parseInt(index));}catch(NumberFormatException ignored){}
        args.add(Integer.toString(offset));
        JSONArray data=new JSONArray();
        try(Cursor ids=getReadableDatabase().rawQuery("SELECT work FROM media WHERE "+where+
                " GROUP BY work ORDER BY max(updated) DESC,work LIMIT 40 OFFSET ?",args.toArray(new String[0]))){
            while(ids.moveToNext()){
                List<JSONObject> program=episodes(ids.getString(0));
                if(!program.isEmpty())data.put(work(program));
            }
        }
        return new JSONObject().put("items",data).put("total",total);
    }

    private List<JSONObject> episodes(String code)throws Exception {
        List<JSONObject> data=new ArrayList<>();
        Set<String> seen=new HashSet<>();
        try(Cursor rows=getReadableDatabase().rawQuery("SELECT data,season,episode FROM media WHERE work=?"+
                " ORDER BY CASE WHEN season=0 THEN 1 ELSE 0 END, season,episode,quality DESC,id",new String[]{code})){
            while(rows.moveToNext()){
                JSONObject item=new JSONObject(rows.getString(0));
                String episode=rows.getInt(1)+":"+rows.getInt(2)+":"+item.optInt("episodeEnd",-1);
                if(seen.add(episode))data.add(item);
            }
        }
        return data;
    }

    private static JSONObject work(List<JSONObject> episodes)throws Exception {
        JSONObject first=new JSONObject(episodes.get(0).toString());
        if(!first.isNull("seriesKey")){
            Set<Integer> seasons=new HashSet<>();
            Set<String> genres=new java.util.LinkedHashSet<>();
            boolean hasCover=false;
            for(JSONObject episode:episodes){
                if(!hasCover&&(episode.has("cover")||episode.has("coverUri"))){
                    first.put("artworkId",episode.getString("artworkId"));
                    hasCover=true;
                }
                seasons.add(episode.optInt("season",1));
                JSONArray tags=episode.optJSONArray("genres");
                if(tags!=null)for(int i=0;i<tags.length();i++)genres.add(tags.getString(i));
            }
            first.put("seasonCount",seasons.size()).put("episodeCount",episodes.size()).put("genres",new JSONArray(genres))
                    .put("season",JSONObject.NULL).put("episode",JSONObject.NULL);
            first.remove("id");
        }
        return first;
    }

    private JSONObject recent()throws Exception {
        JSONArray result=new JSONArray();
        Set<String> seen=new HashSet<>();
        try(Cursor rows=getReadableDatabase().rawQuery("SELECT media.data,media.work,progress.position,progress.duration FROM progress JOIN media ON media.id=progress.id"+
                " WHERE progress.finished=0 AND progress.position>5 ORDER BY progress.updated DESC",null)){
            while(result.length()<40&&rows.moveToNext()){
                if(!seen.add(rows.getString(1)))continue;
                JSONObject entry=new JSONObject(rows.getString(0));
                if(!entry.isNull("seriesKey")){
                    List<JSONObject> series=episodes(rows.getString(1));
                    if(!series.isEmpty())entry.put("artworkId",work(series).getString("artworkId"));
                }
                result.put(entry.put("position",rows.getDouble(2)).put("duration",rows.getDouble(3)));
            }
        }
        return new JSONObject().put("items",result);
    }

    void scanCloud(List<AliyunCloud.Folder> selected,OnScan progress)throws Exception {
        if(selected.isEmpty())throw new IOException("请选择要扫描的目录");
        Set<String> visited=new HashSet<>();
        Map<String,Map<String,String>> folderArt=new HashMap<>();
        ArrayDeque<AliyunCloud.Folder> queue=new ArrayDeque<>();
        for(AliyunCloud.Folder folder:selected){
            boolean insideOther=false;
            for(AliyunCloud.Folder root:selected){
                if(folder.drive.equals(root.drive)&&folder.path.startsWith(root.path+"/")){
                    insideOther=true;
                    break;
                }
            }
            if(!insideOther)queue.add(folder);
        }
        List<ContentValues> videos=new ArrayList<>();
        while(!queue.isEmpty()){
            AliyunCloud.Folder folder=queue.removeFirst();
            if(!visited.add(folder.key()))continue;
            checkScanSize(visited.size());
            progress.update(visited.size(),videos.size(),folder.path);
            List<AliyunCloud.File> files=cloud.list(folder);
            Map<String,String> covers=new HashMap<>();
            Set<String> works=new HashSet<>();
            for(AliyunCloud.File file:files){
                if(file.directory)queue.addLast(file.child());
                else if(MediaNames.video(file.name))works.add(MediaNames.parse(file.name,folder.path).workKey);
                else if(imageName(file.name))covers.put(coverKey(file.name),file.id);
            }
            folderArt.put(folder.drive+"/"+folder.path,covers);
            for(AliyunCloud.File file:files){
                if(file.directory||!MediaNames.video(file.name))continue;
                MediaNames name=MediaNames.parse(file.name,folder.path);
                String cover=coverFor(covers,name,works.size());
                if(cover==null)cover=parentCover(folderArt,folder.drive+"/"+folder.path,name);
                JSONObject media=new JSONObject().put("drive",folder.drive).put("file",file.id);
                if(cover!=null)media.put("cover",cover);
                videos.add(row("a:"+cloud.identity()+":"+file.key(),"aliyun",name,file.name,folder.path,media));
            }
        }
        replace("aliyun",videos);
        JSONArray roots=new JSONArray();
        for(AliyunCloud.Folder folder:selected)roots.put(folder.json());
        preferences.edit().putString("aliyun-roots",roots.toString()).apply();
        progress.update(visited.size(),videos.size(),"");
    }

    private static boolean imageName(String name){
        return name.toLowerCase(java.util.Locale.ROOT).matches(".*\\.(jpe?g|png|webp|avif)$");
    }

    private static String coverKey(String name){return MediaNames.key(name.substring(0,name.lastIndexOf('.')));}

    private static String coverFor(Map<String,String> covers,MediaNames name,int works){
        String title=MediaNames.key(name.title);
        for(String suffix:new String[]{"poster","cover","海报","封面",""}){
            String result=covers.get(title+suffix);
            if(result!=null)return result;
        }
        if(works==1)for(String label:new String[]{"poster","海报","folder","cover","封面","剧卡","宣传海报"}){
            String result=covers.get(label);
            if(result!=null)return result;
        }
        return null;
    }

    private static String parentCover(Map<String,Map<String,String>> folders,String path,MediaNames name){
        String title=MediaNames.key(name.title);
        int slash;
        while((slash=path.lastIndexOf('/'))>0){
            path=path.substring(0,slash);
            Map<String,String> images=folders.get(path);
            if(images==null)continue;
            String parent=MediaNames.key(path.substring(path.lastIndexOf('/')+1));
            String cover=coverFor(images,name,parent.equals(title)||parent.matches(java.util.regex.Pattern.quote(title)+"(?:19|20)\\d{2}")?1:0);
            if(cover!=null)return cover;
        }
        return null;
    }

    String phoneFolder(){return preferences.getString("phone-root","");}

    void scanPhone(Uri tree,OnScan progress)throws Exception {
        android.content.ContentResolver resolver=context.getContentResolver();
        String root=android.provider.DocumentsContract.getTreeDocumentId(tree);
        Set<String> visited=new HashSet<>();
        ArrayDeque<String[]> queue=new ArrayDeque<>();
        queue.add(new String[]{root,"手机文件夹"});
        Map<String,Map<String,String>> folderArt=new HashMap<>();
        List<ContentValues> videos=new ArrayList<>();
        String[] columns={"document_id","_display_name","mime_type"};
        while(!queue.isEmpty()){
            String[] folder=queue.removeFirst();
            if(!visited.add(folder[0]))continue;
            checkScanSize(visited.size());
            progress.update(visited.size(),videos.size(),folder[1]);
            Uri children=android.provider.DocumentsContract.buildChildDocumentsUriUsingTree(tree,folder[0]);
            Map<String,String> covers=new HashMap<>();
            Map<String,String> files=new LinkedHashMap<>();
            Set<String> works=new HashSet<>();
            try(Cursor entries=resolver.query(children,columns,null,null,null)){
                if(entries==null)throw new IOException("无法读取所选文件夹，请重新选择");
                while(entries.moveToNext()){
                    String document=entries.getString(0), name=entries.getString(1);
                    if(document==null||name==null)continue;
                    if(android.provider.DocumentsContract.Document.MIME_TYPE_DIR.equals(entries.getString(2))){
                        queue.add(new String[]{document,folder[1]+"/"+name});
                        continue;
                    }
                    String url=android.provider.DocumentsContract.buildDocumentUriUsingTree(tree,document).toString();
                    if(MediaNames.video(name)){
                        works.add(MediaNames.parse(name,folder[1]).workKey);
                        files.put(url,name);
                    }else if(imageName(name))covers.put(coverKey(name),url);
                }
            }
            folderArt.put(folder[1],covers);
            for(Map.Entry<String,String> entry:files.entrySet()){
                MediaNames name=MediaNames.parse(entry.getValue(),folder[1]);
                String cover=coverFor(covers,name,works.size());
                if(cover==null)cover=parentCover(folderArt,folder[1],name);
                JSONObject media=new JSONObject().put("uri",entry.getKey());
                if(cover!=null)media.put("coverUri",cover);
                videos.add(row("p:"+entry.getKey(),"phone",name,entry.getValue(),folder[1],media));
            }
        }
        replace("phone",videos);
        preferences.edit().putString("phone-root",tree.toString()).apply();
        progress.update(visited.size(),videos.size(),"");
    }

    private static void checkScanSize(int folders)throws IOException {
        if(Thread.currentThread().isInterrupted())throw new IOException("已取消扫描");
        if(folders>10_000)throw new IOException("目录较大，请缩小扫描范围");
    }

    JSONObject importOnline(OnlineCatalog.Hit hit) throws Exception {
        String source = "online:" + hit.provider.id + ":" + hit.id;
        OnlineCatalog.Hit detail = online.detail(hit);
        List<ContentValues> rows = new ArrayList<>();
        JSONObject first = null, selected = null;
        int requestedSeason = MediaNames.onlineSeason(hit.title);
        Map<String, OnlineCatalog.Episode> episodes = OnlineCatalog.episodes(detail);
        for (OnlineCatalog.Episode episode : episodes.values()) {
            List<String> urls = new ArrayList<>(episode.urls);
            if (urls.isEmpty()) continue;
            // Keep the saved playback ID when a previously implicit season is corrected.
            int idSeason = episode.idSeason != episode.season && episodes.containsKey(episode.idSeason + ":" + episode.episode)
                    ? episode.season : episode.idSeason;
            String id = source + ":" + idSeason + ":" + episode.episode;
            JSONObject data = new JSONObject().put("onlineUrl", urls.get(0))
                    .put("vodAlternatives", new JSONArray(urls.subList(1, urls.size())))
                    .put("vodSource", hit.provider.id).put("vodName", hit.provider.name)
                    .put("vodTitle", detail.title).put("overview", OnlineCatalog.text(detail.record, "vod_content", 1200));
            String poster = detail.record.optString("vod_pic");
            if (OnlineCatalog.https(poster)) data.put("poster", poster);
            rows.add(row(id, source, MediaNames.online(detail, episode), detail.title, "", data));
            if (first == null) first = data;
            if (selected == null && episode.season == requestedSeason) selected = data;
        }
        if (first == null) throw new IOException("该片源暂无可播放的视频");
        if (requestedSeason >= 0 && !first.isNull("seriesKey") && selected == null) {
            throw new IOException("该片源未返回第 " + requestedSeason + " 季的分集");
        }
        replace(source, rows);
        return item((selected == null ? first : selected).getString("id"));
    }

    boolean autoHdScrape() { return preferences.getBoolean("auto-hd-scrape", true); }
    void setAutoHdScrape(boolean value) { preferences.edit().putBoolean("auto-hd-scrape", value).apply(); }
    boolean anime4kEnhancement() { return preferences.getBoolean("anime4k-enhancement", true); }
    void setAnime4kEnhancement(boolean value) { preferences.edit().putBoolean("anime4k-enhancement", value).apply(); }

    boolean autoMetadata() { return preferences.getBoolean("auto-metadata", true); }
    void setAutoMetadata(boolean value) { preferences.edit().putBoolean("auto-metadata", value).apply(); }

    int scrapeMetadata(boolean manual) throws Exception {
        String token = metadata.credential();
        if (token.isEmpty()) {
            if (manual) throw new IOException("请先配置 TMDB");
            return 0;
        }
        if (!manual && !autoMetadata()) return 0;
        Map<String, JSONObject> works = new LinkedHashMap<>();
        long retryBefore = manual ? System.currentTimeMillis() : System.currentTimeMillis() - 7L * 24 * 60 * 60 * 1000;
        String sql = "SELECT media.work,media.data FROM media LEFT JOIN tmdb_media ON tmdb_media.work=media.work"
                + " WHERE tmdb_media.work IS NULL OR (tmdb_media.data IS NULL AND tmdb_media.checked < ?)"
                + " GROUP BY media.work ORDER BY MAX(media.updated) DESC";
        try (Cursor cursor = getReadableDatabase().rawQuery(sql, new String[]{String.valueOf(retryBefore)})) {
            while (cursor.moveToNext()) works.put(cursor.getString(0), new JSONObject(cursor.getString(1)));
        }
        int count = 0;
        for (Map.Entry<String, JSONObject> work : works.entrySet()) {
            if (Thread.interrupted()) throw new InterruptedException();
            JSONObject found = metadata.lookup(token, work.getValue());
            if (Thread.interrupted()) throw new InterruptedException();
            saveMetadata(work.getKey(), found);
            if (found != null) count++;
            if (works.size() > 1) Thread.sleep(250);
        }
        return count;
    }

    private void saveMetadata(String key, JSONObject data) throws Exception {
        ContentValues lookup = new ContentValues();
        lookup.put("work", key);
        lookup.put("checked", System.currentTimeMillis());
        if (data == null) lookup.putNull("data"); else lookup.put("data", data.toString());
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            db.insertWithOnConflict("tmdb_media", null, lookup, SQLiteDatabase.CONFLICT_REPLACE);
            if (data != null) try (Cursor rows = db.rawQuery("SELECT id,data FROM media WHERE work=?", new String[]{key})) {
                while (rows.moveToNext()) {
                    JSONObject item = new JSONObject(rows.getString(1));
                    PhoneMetadata.apply(item, data);
                    ContentValues patch = new ContentValues();
                    patch.put("data", item.toString());
                    db.update("media", patch, "id=?", new String[]{rows.getString(0)});
                }
            }
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }

    private static ContentValues row(String id,String source,MediaNames name,String file,String path,JSONObject data)throws Exception {
        JSONArray genres=new JSONArray();
        StringBuilder genreIndex=new StringBuilder("|");
        for(String genre:MediaNames.GENRES){
            boolean tagged=path.contains("/"+genre+"/")||path.endsWith("/"+genre)
                    ||file.contains("["+genre+"]")||file.contains("【"+genre+"】");
            if(tagged||(genre.equals("动画")&&name.section.equals("anime"))){
                genres.put(genre);
                genreIndex.append(genre).append('|');
            }
        }
        data.put("id",id).put("section",name.section).put("title",name.title)
                .put("seriesKey",name.seriesKey==null?JSONObject.NULL:name.seriesKey)
                .put("year",name.year<0?JSONObject.NULL:name.year)
                .put("season",name.season<0?JSONObject.NULL:name.season)
                .put("episode",name.episode<0?JSONObject.NULL:name.episode)
                .put("episodeEnd",name.episodeEnd<0?JSONObject.NULL:name.episodeEnd)
                .put("artworkId",id).put("genres",genres);
        ContentValues row=new ContentValues();
        row.put("id",id);
        row.put("type",source);
        row.put("work",name.workKey);
        row.put("section",name.section);
        row.put("search",MediaNames.key(name.title+" "+file));
        row.put("genres",genreIndex.toString());
        row.put("season",name.season);
        row.put("episode",name.episode);
        row.put("quality",MediaNames.quality(file));
        row.put("updated",System.currentTimeMillis());
        row.put("data",data.toString());
        return row;
    }

    private void replace(String type,List<ContentValues> videos) throws Exception {
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try{
            db.delete("media","type = ?",new String[]{type});
            for (ContentValues video : videos) {
                try (Cursor match = db.rawQuery("SELECT data FROM tmdb_media WHERE work=? AND data IS NOT NULL", new String[]{video.getAsString("work")})) {
                    if (match.moveToFirst()) {
                        JSONObject item = new JSONObject(video.getAsString("data"));
                        PhoneMetadata.apply(item, new JSONObject(match.getString(0)));
                        video.put("data", item.toString());
                    }
                }
                db.insertWithOnConflict("media", null, video, SQLiteDatabase.CONFLICT_REPLACE);
            }
            db.setTransactionSuccessful();
        }finally{db.endTransaction();}
    }

    @Override public Bitmap artwork(String id,String unused){
        try{
            JSONObject data=item(id);
            if(data==null)return null;
            if (data.has("onlineUrl")) {
                String poster = data.optString("poster");
                return OnlineCatalog.https(poster) ? SyncClient.decodeImage(OnlineCatalog.download(poster, 4_000_000)) : null;
            }
            String remotePoster = data.optString("poster");
            if (OnlineCatalog.https(remotePoster)) try {
                Bitmap picture = SyncClient.decodeImage(OnlineCatalog.download(remotePoster, 4_000_000));
                if (picture != null) return picture;
            } catch (Exception ignored) {}
            if(data.has("uri")){
                if(data.has("coverUri"))try(java.io.InputStream stream=context.getContentResolver().openInputStream(Uri.parse(data.getString("coverUri")))){
                    Bitmap cover=stream==null?null:SyncClient.decodeImage(SyncClient.read(stream,4_000_000));
                    if(cover!=null)return cover;
                }catch(Exception ignored){}
                return frame(new JSONObject().put("url",data.getString("uri")));
            }
            String drive=data.getString("drive"), file=data.getString("file");
            if(data.has("cover"))try{
                Bitmap cover=AliyunCloud.image(cloud.thumbnail(drive,data.getString("cover"),false));
                if(cover!=null)return cover;
            }catch(Exception ignored){}
            try{
                Bitmap start=AliyunCloud.image(cloud.thumbnail(drive,file,true));
                if(hasPicture(start))return start;
                if(start!=null)start.recycle();
            }catch(Exception ignored){}
            return frame(cloud.play(drive,file,false));
        }catch(Exception error){return null;}
    }

    private Bitmap frame(JSONObject target)throws Exception {
        MediaMetadataRetriever retriever=new MediaMetadataRetriever();
        try{
            String url=target.getString("url");
            if(url.startsWith("content://"))retriever.setDataSource(context,Uri.parse(url));
            else{
                Map<String,String> headers=new HashMap<>();
                JSONObject data=target.optJSONObject("headers");
                if(data!=null)for(Iterator<String> keys=data.keys();keys.hasNext();){
                    String key=keys.next();
                    headers.put(key,data.getString(key));
                }
                retriever.setDataSource(url,headers);
            }
            for(long time=0;time<=4_000_000;time+=400_000){
                Bitmap bitmap=retriever.getFrameAtTime(time,MediaMetadataRetriever.OPTION_CLOSEST);
                if(bitmap==null)continue;
                if(hasPicture(bitmap)){
                    int width=Math.min(bitmap.getWidth(),540);
                    Bitmap cover=Bitmap.createScaledBitmap(bitmap,width,Math.max(1,width*bitmap.getHeight()/bitmap.getWidth()),true);
                    if(cover!=bitmap)bitmap.recycle();
                    return cover;
                }
                bitmap.recycle();
            }
            return null;
        }finally{retriever.release();}
    }

    private static boolean hasPicture(Bitmap bitmap){
        if(bitmap==null)return false;
        for(int y=1;y<=7;y++)for(int x=1;x<=7;x++){
            int pixel=bitmap.getPixel(x*bitmap.getWidth()/8,y*bitmap.getHeight()/8);
            if(android.graphics.Color.red(pixel)+android.graphics.Color.green(pixel)+android.graphics.Color.blue(pixel)>105)return true;
        }
        return false;
    }
}

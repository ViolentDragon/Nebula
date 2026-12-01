package com.nebula.mediaplayer;

import android.content.Context;
import android.util.Base64;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import javax.net.ssl.HttpsURLConnection;

final class AliyunCloud {
    private static final String SITE = "https://www.aliyundrive.com";
    private static final String PASSPORT = "https://passport.aliyundrive.com/newlogin/qrcode/";
    private static final String PARAMS = "?appName=aliyun_drive&fromSite=52&appEntrance=web&isMobile=false&lang=zh_CN&_bx-v=2.5.3";
    private static final String API = "https://api.aliyundrive.com";
    private static final String TOKEN_API = "https://auth.aliyundrive.com/v2/account/token";
    private static final String AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";
    private final PairingStore store;
    private JSONObject account;
    private boolean loaded;

    AliyunCloud(Context context) { store = new PairingStore(context, "aliyun-mobile"); }

    static final class Login {
        final String code, t, ck;
        final long start=System.currentTimeMillis();
        Login(JSONObject data) throws Exception {
            code=data.getString("codeContent");
            t=data.getString("t");
            ck=data.getString("ck");
            if(code.isEmpty()||ck.isEmpty()||t.isEmpty())throw new IOException("阿里云盘没有返回二维码");
        }
    }

    static final class Folder {
        final String drive, id, path;
        Folder(String drive,String id,String path){this.drive=drive;this.id=id;this.path=path;}
        String key(){return drive+":"+id;}
        JSONObject json() throws Exception {return new JSONObject().put("drive",drive).put("id",id).put("path",path);}
        static Folder from(JSONObject data) throws Exception {
            return new Folder(data.getString("drive"),data.getString("id"),data.getString("path"));
        }
    }

    static final class File {
        final Folder folder;
        final String id, name;
        final boolean directory;
        File(Folder folder,JSONObject entry) {
            this.folder=folder;
            id=entry.optString("file_id",entry.optString("id"));
            name=entry.optString("name");
            directory=entry.optString("type").equals("folder");
        }
        String key(){return folder.drive+":"+id;}
        Folder child(){return new Folder(folder.drive,id,folder.path+"/"+name);}
    }

    static final class ApiError extends IOException {
        final int status;
        ApiError(int status,String message){super(message);this.status=status;}
    }

    synchronized boolean connected() {
        if(!loaded){
            loaded=true;
            try {
                String encoded=store.read();
                if(!encoded.isEmpty())account=new JSONObject(encoded);
            } catch(Exception ignored){ }
        }
        return account!=null;
    }

    synchronized String name(){return connected()?account.optString("name","阿里云盘"):"";}
    synchronized String identity(){return connected()?account.optString("identity"):"";}

    synchronized void disconnect(){loaded=true;account=null;store.clear();}

    Login startLogin() throws Exception {
        return new Login(request(PASSPORT+"generate.do"+PARAMS,null,null,null).getJSONObject("content").getJSONObject("data"));
    }

    String poll(Login login) throws Exception {
        if(System.currentTimeMillis()-login.start>=180_000)return "EXPIRED";
        JSONObject data=request(PASSPORT+"query.do"+PARAMS,
                "t="+SyncClient.query(login.t)+"&ck="+SyncClient.query(login.ck),
                "application/x-www-form-urlencoded",null).getJSONObject("content").getJSONObject("data");
        String status=data.optString("qrCodeStatus").toUpperCase(Locale.ROOT);
        if(!status.equals("CONFIRMED"))return status;
        Object payload=data.opt("bizExt");
        if(payload instanceof String)payload=new JSONObject(new String(Base64.decode((String)payload,Base64.DEFAULT),StandardCharsets.UTF_8));
        String access=first(payload,0,"accessToken","access_token");
        String refresh=first(payload,0,"refreshToken","refresh_token");
        if(access.isEmpty()||refresh.isEmpty())throw new IOException("已确认扫码，但阿里云盘没有返回有效授权");
        JSONObject token=token(access,refresh,first(payload,0,"expiresIn","expires_in"));
        try { token=refresh(refresh); } catch(Exception ignored) { }
        JSONObject profile;
        try {
            profile=request("https://user.aliyundrive.com/v2/user/get","{}","application/json",token.getString("access"));
            if(first(profile,0,"resource_drive_id","backup_drive_id","default_drive_id","drive_id").isEmpty())
                profile=request(API+"/v2/user/get","{}","application/json",token.getString("access"));
        }catch(IOException error) {
            profile=request(API+"/v2/user/get","{}","application/json",token.getString("access"));
        }

        JSONArray drives=new JSONArray();
        Set<String> found=new HashSet<>();
        String[] keys={"resource_drive_id","backup_drive_id","default_drive_id","drive_id"};
        String[] labels={"资源库","备份盘","默认网盘","网盘"};
        for(int i=0;i<keys.length;i++){
            String id=profile.optString(keys[i],"");
            if(validId(id)&&found.add(id))drives.put(new Folder(id,"root",labels[i]).json());
        }
        if(drives.length()==0)throw new IOException("未找到可读取的阿里云盘");
        String name=first(profile,0,"display_name","nick_name","user_name");
        String user=profile.optString("user_id",drives.getJSONObject(0).getString("drive"));
        token.put("name",name.isEmpty()?"阿里云盘":name).put("drives",drives).put("identity",user);
        synchronized(this){store.write(token.toString());account=token;loaded=true;}
        return "CONFIRMED";
    }

    synchronized List<Folder> drives() throws Exception {
        if(!connected())throw new IOException("请先登录阿里云盘");
        List<Folder> result=new ArrayList<>();
        JSONArray entries=account.getJSONArray("drives");
        for(int i=0;i<entries.length();i++)result.add(Folder.from(entries.getJSONObject(i)));
        return result;
    }

    List<File> list(Folder folder) throws Exception {
        try {return list(folder,"/adrive/v3/file/list");}
        catch(ApiError e){if(e.status!=404)throw e; return list(folder,"/v2/file/list");}
    }

    private List<File> list(Folder folder,String route) throws Exception {
        if(!validId(folder.drive)||!validId(folder.id))throw new IOException("目录标识无效");
        List<File> result=new ArrayList<>();
        String marker="";
        for(int page=0;page<70;page++){
            JSONObject body=new JSONObject().put("drive_id",folder.drive).put("parent_file_id",folder.id)
                    .put("limit",200).put("order_by","name").put("order_direction","ASC").put("fields","*");
            if(!marker.isEmpty())body.put("marker",marker);
            JSONObject response=api(route,body);
            JSONArray items=response.optJSONArray("items");
            if(items==null)throw new IOException("阿里云盘没有返回有效目录");
            for(int i=0;i<items.length();i++){
                File item=new File(folder,items.getJSONObject(i));
                if(validId(item.id)&&!item.name.isEmpty())result.add(item);
            }
            String next=response.optString("next_marker","");
            if(next.isEmpty())return result;
            if(next.equals(marker))throw new IOException("目录分页重复，请稍后重试");
            marker=next;
        }
        throw new IOException("目录过大，请按子目录扫描");
    }

    static boolean validId(String id){return id!=null&&id.matches("[A-Za-z0-9_\\-]{1,100}");}

    private synchronized String access() throws Exception {
        if(!connected())throw new IOException("请先登录阿里云盘");
        long expiry=account.optLong("expiry");
        if(expiry>0&&expiry-System.currentTimeMillis()<60_000)rotate();
        return account.getString("access");
    }

    private synchronized void rotate() throws Exception {
        JSONObject replacement=refresh(account.getString("refresh"));
        replacement.put("name",account.getString("name")).put("drives",account.getJSONArray("drives"))
                .put("identity",account.getString("identity"));
        store.write(replacement.toString());
        account=replacement;
    }

    private JSONObject api(String path,JSONObject body) throws Exception {
        String current=access();
        try {return request(API+path,body.toString(),"application/json",current);}
        catch(ApiError error) {
            if(error.status!=401)throw error;
            synchronized(this){if(connected()&&account.getString("access").equals(current))rotate();}
            return request(API+path,body.toString(),"application/json",access());
        }
    }

    private static JSONObject token(String access,String refresh,String duration) throws Exception {
        long expiry=0;
        try {long secs=Long.parseLong(duration);if(secs>0&&secs<86_400*365L)expiry=System.currentTimeMillis()+secs*1000;}
        catch(NumberFormatException ignored){}
        return new JSONObject().put("access",access).put("refresh",refresh).put("expiry",expiry);
    }

    private static JSONObject refresh(String refresh) throws Exception {
        JSONObject body=new JSONObject().put("grant_type","refresh_token").put("refresh_token",refresh);
        JSONObject data=request(TOKEN_API,body.toString(),"application/json",null);
        String access=data.optString("access_token");
        if(access.isEmpty())throw new IOException("阿里云盘授权已失效，请重新登录");
        return token(access,data.optString("refresh_token",refresh),data.optString("expires_in"));
    }

    private static String first(Object node,int depth,String ...keys){
        if(depth>10)return "";
        if(node instanceof JSONObject){
            JSONObject data=(JSONObject)node;
            for(String key:keys){
                Object value=data.opt(key);
                if(value instanceof String&&!((String)value).isEmpty()||value instanceof Number)return String.valueOf(value);
            }
            Iterator<String> names=data.keys();
            while(names.hasNext()){
                String nested=first(data.opt(names.next()),depth+1,keys);
                if(!nested.isEmpty())return nested;
            }
        }else if(node instanceof JSONArray){
            JSONArray list=(JSONArray)node;
            for(int i=0;i<list.length();i++){
                String nested=first(list.opt(i),depth+1,keys);
                if(!nested.isEmpty())return nested;
            }
        }
        return "";
    }

    private static JSONObject request(String url,String body,String type,String access) throws Exception {
        HttpsURLConnection connection=(HttpsURLConnection)new URL(url).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(9000);
        connection.setReadTimeout(24000);
        connection.setRequestProperty("User-Agent",AGENT);
        connection.setRequestProperty("Origin",SITE);
        connection.setRequestProperty("Referer",SITE+"/");
        connection.setRequestProperty("Accept","application/json, text/plain, */*");
        if(access!=null)connection.setRequestProperty("Authorization","Bearer "+access);
        try{
            if(body!=null){
                byte[] bytes=body.getBytes(StandardCharsets.UTF_8);
                connection.setRequestMethod("POST");
                connection.setRequestProperty("Content-Type",type);
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(bytes.length);
                try(OutputStream stream=connection.getOutputStream()){stream.write(bytes);}
            }
            int status=connection.getResponseCode();
            if(status>=300)throw new ApiError(status,status==401?"阿里云盘授权已失效，请重新登录":"阿里云盘请求失败（"+status+"）");
            try(InputStream stream=connection.getInputStream()){
                return new JSONObject(new String(SyncClient.read(stream,8_000_000),StandardCharsets.UTF_8));
            }
        } finally {connection.disconnect();}
    }

    JSONObject play(String drive,String file,boolean previewOnly) throws Exception {
        JSONObject body=new JSONObject().put("drive_id",drive).put("file_id",file);
        if(!previewOnly)try {
            JSONObject raw=api("/v2/file/get_download_url",new JSONObject(body.toString()).put("expire_sec",14400));
            String url=raw.optString("url");
            if(!usable(url))url=raw.optString("cdn_url");
            if(usable(url))return target(url).put("previewAvailable",true);
        }catch(ApiError error){if(error.status==401)throw error;}
        boolean preparing=false;
        String best="";
        int bestRank=Integer.MAX_VALUE;
        List<String> quality=java.util.Arrays.asList("UHD","FHD","HD","SD","LD");
        for(String category:new String[]{"live_transcoding","quick_video"}){
            try {
                JSONObject response=api("/v2/file/get_video_preview_play_info",new JSONObject(body.toString()).put("category",category));
                preparing=preparing||"VideoPreviewWaitAndRetry".equals(response.optString("code"));
                JSONObject info=response.optJSONObject("video_preview_play_info");
                if(info==null)continue;
                for(String key:new String[]{"live_transcoding_task_list","quick_video_list"}){
                    JSONArray tasks=info.optJSONArray(key);
                    if(tasks==null)continue;
                    for(int i=0;i<tasks.length();i++){
                        JSONObject task=tasks.optJSONObject(i);
                        if(task==null)continue;
                        String status=task.optString("status");
                        if(status.equals("running")||status.equals("pending"))preparing=true;
                        String url=task.optString("url");
                        if((status.isEmpty()||status.equals("finished"))&&usable(url)){
                            int rank=quality.indexOf(task.optString("template_id"));
                            if(rank<0)rank=quality.size();
                            if(rank<bestRank){bestRank=rank;best=url;}
                        }
                    }
                }
                if(!best.isEmpty())return target(best);
            }catch(ApiError error){if(error.status==401)throw error;}
        }
        throw new IOException(preparing?"阿里云盘正在转码，请稍后重试":"阿里云盘暂时没有返回可播放地址");
    }

    private static JSONObject target(String url)throws Exception {
        return new JSONObject().put("url",url).put("headers",new JSONObject().put("Referer",SITE+"/").put("User-Agent",AGENT));
    }

    String thumbnail(String drive,String file,boolean video) throws Exception {
        JSONObject entry=api("/v2/file/get",new JSONObject().put("drive_id",drive).put("file_id",file)
                .put(video?"video_thumbnail_process":"image_thumbnail_process",video?"video/snapshot,t_0,f_jpg,w_480":"image/resize,w_480/format,jpg"));
        return entry.optString("thumbnail");
    }

    static boolean usable(String url){
        return url!=null&&url.startsWith("https://")&&url.indexOf('{')<0&&url.indexOf('}')<0;
    }

    static android.graphics.Bitmap image(String url) throws Exception {
        if(!usable(url))return null;
        HttpsURLConnection connection=(HttpsURLConnection)new URL(url).openConnection();
        connection.setInstanceFollowRedirects(false);
        connection.setRequestProperty("Referer",SITE+"/");
        connection.setRequestProperty("User-Agent",AGENT);
        connection.setConnectTimeout(4500);
        connection.setReadTimeout(7500);
        try{
            if(connection.getResponseCode()!=200)return null;
            try(InputStream stream=connection.getInputStream()){
                byte[] bytes=SyncClient.read(stream,4_000_000);
                return SyncClient.decodeImage(bytes);
            }
        }finally{connection.disconnect();}
    }
}

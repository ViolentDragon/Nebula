package com.nebula.mediaplayer;

import android.app.AlertDialog;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.net.Uri;
import android.view.Gravity;
import android.view.View;
import android.widget.CheckBox;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import com.google.zxing.BarcodeFormat;
import com.google.zxing.qrcode.QRCodeWriter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

final class SourcePages {
    static final int PHONE_FOLDER=401;
    private final MainActivity activity;
    private final StandaloneLibrary library;
    private final Map<String,AliyunCloud.Folder> selected=new LinkedHashMap<>();
    private final List<AliyunCloud.Folder> parents=new ArrayList<>();
    private boolean scanning;
    private java.util.concurrent.Future<?> metadataTask;

    SourcePages(MainActivity activity,StandaloneLibrary library){
        this.activity=activity;
        this.library=library;
    }

    void home(){
        LinearLayout body=activity.sourceScreen("sources","存储源",activity::openPhoneLibrary);
        body.addView(activity.heading("阿里云盘",20));
        TextView cloudStatus=description(body,"正在读取登录状态…");
        int ticket=activity.pageTicket();
        activity.async(ticket,() -> library.cloud.name(),name -> {
            cloudStatus.setText(name.isEmpty()?"登录后选择要扫描的文件夹": "已登录 · "+name);
            body.addView(activity.chip(name.isEmpty()?"扫码登录":"选择扫描文件夹",true,
                    name.isEmpty()?this::login:this::choose));
            if(!name.isEmpty())body.addView(activity.action("重新登录",this::login));
            appendOtherSources(body);
        }, cloudStatus::setText);
    }

    private void appendOtherSources(LinearLayout body){
        section(body,"手机文件夹","选一个文件夹，把其中的视频添加到手机影库。");
        body.addView(activity.chip("选择手机文件夹",false,this::pickPhone));
        if(!library.phoneFolder().isEmpty())body.addView(activity.action("重新扫描手机文件夹",
                () -> scan(null,Uri.parse(library.phoneFolder()),0)));
        section(body,"在线片源","从内置点播源搜索并加入手机影库。");
        body.addView(activity.chip("搜索在线片源",false,() -> online("")));
        section(body,"自动刮削","在线播放默认 1080p，可在播放页选择 2K 或 4K。");
        CheckBox hd=new CheckBox(activity);
        hd.setText("播放低清源时自动查找高清线路");
        hd.setTextColor(MainActivity.FG);
        hd.setChecked(library.autoHdScrape());
        hd.setOnCheckedChangeListener((button,value) -> library.setAutoHdScrape(value));
        body.addView(hd);
        CheckBox anime=new CheckBox(activity);
        anime.setText("Anime4K 动漫画质增强");
        anime.setTextColor(MainActivity.FG);
        anime.setChecked(library.anime4kEnhancement());
        anime.setOnCheckedChangeListener((button,value) -> library.setAnime4kEnhancement(value));
        body.addView(anime);
        body.addView(activity.action("TMDB 影片资料刮削",this::metadata));
        section(body,"电脑影库","在同一局域网时，可以另外打开电脑上的影库。");
        body.addView(activity.chip("连接电脑影库",false,activity::openDesktopPair));
    }

    void online(String initial) {
        LinearLayout body = activity.sourceScreen("online", "在线片源", activity::openPhoneLibrary);
        android.widget.EditText input = new android.widget.EditText(activity);
        input.setSingleLine(true);
        input.setHint("搜索电影、电视剧或动漫");
        input.setTextColor(MainActivity.FG);
        input.setHintTextColor(MainActivity.MUTED);
        input.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH);
        input.setText(initial);
        body.addView(input);
        TextView status = description(body, "从 6 个内置点播源查找视频");
        LinearLayout results = activity.column();
        int page = activity.pageTicket();
        int[] revision = {0};
        Runnable search = () -> {
            String query = input.getText().toString().trim();
            if (query.isEmpty()) { status.setText("请输入片名"); return; }
            int request = ++revision[0];
            results.removeAllViews();
            status.setText("正在搜索在线片源…");
            activity.async(page, () -> library.online.search(query), response -> {
                if (request != revision[0]) return;
                status.setText((response.hits.isEmpty() ? "暂未找到匹配的片源" : "找到 " + response.hits.size() + " 条结果") +
                        (response.unavailable > 0 ? " · " + response.unavailable + " 个片源暂时无法连接" : ""));
                for (OnlineCatalog.Hit hit : response.hits) {
                    TextView option = activity.action(hit.title + " · " + hit.provider.name +
                            (hit.remark.isEmpty() ? "" : " · " + hit.remark), () -> {
                        int choice = ++revision[0];
                        status.setText("正在读取分集并加入手机影库…");
                        activity.async(page, () -> library.importOnline(hit), item -> {
                            activity.queueMetadata();
                            if (choice == revision[0]) activity.openOnlineItem(item);
                        }, message -> { if (choice == revision[0]) status.setText(message); });
                    });
                    results.addView(option);
                }
            }, message -> { if (request == revision[0]) status.setText(message); });
        };
        body.addView(activity.chip("搜索", true, search));
        body.addView(results);
        input.setOnEditorActionListener((box, action, event) -> {
            if (action != android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH) return false;
            search.run();
            return true;
        });
        if (!initial.trim().isEmpty()) search.run();
    }

    private void metadata() {
        LinearLayout body = activity.sourceScreen("metadata", "影片资料刮削", this::home);
        int page = activity.pageTicket();
        TextView status = description(body, "配置 TMDB 后可补全海报、简介和评分。");
        CheckBox automatic = new CheckBox(activity);
        automatic.setText("入库后自动刮削影片资料");
        automatic.setTextColor(MainActivity.FG);
        automatic.setChecked(library.autoMetadata());
        automatic.setOnCheckedChangeListener((button, checked) -> library.setAutoMetadata(checked));
        body.addView(automatic);
        android.widget.EditText credential = new android.widget.EditText(activity);
        credential.setSingleLine(true);
        credential.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        credential.setHint("TMDB 读取令牌或 v3 API Key");
        credential.setTextColor(MainActivity.FG);
        credential.setHintTextColor(MainActivity.MUTED);
        body.addView(credential);
        body.addView(activity.chip("验证并保存", true, () -> {
            String secret = credential.getText().toString();
            if (secret.trim().isEmpty()) { status.setText("请填写 TMDB 凭据"); return; }
            status.setText("正在验证…");
            activity.async(page, () -> { library.metadata.configure(secret); return true; }, ok -> {
                credential.setText("");
                status.setText("TMDB 已配置");
                activity.queueMetadata();
            }, status::setText);
        }));
        activity.async(page, () -> !library.metadata.credential().isEmpty(), configured -> {
            if (configured) status.setText("TMDB 已配置");
        }, status::setText);
        body.addView(activity.action("补全现有影库", () -> {
            if (metadataTask != null && !metadataTask.isDone()) { status.setText("正在补全影片资料…"); return; }
            status.setText("正在补全影片资料…");
            metadataTask = activity.scrapeMetadata(page, count -> {
                activity.clearArtwork();
                status.setText("完成 · 已匹配 " + count + " 部作品");
            }, status::setText);
        }));
        body.addView(activity.action("取消补全", () -> {
            if (metadataTask != null && metadataTask.cancel(true)) status.setText("已取消补全");
        }));
        body.addView(activity.action("移除 TMDB 凭据", () -> {
            if (metadataTask != null) metadataTask.cancel(true);
            activity.async(page, () -> { library.metadata.configure(""); return true; },
                    value -> status.setText("TMDB 凭据已移除"), status::setText);
        }));
    }

    private void section(LinearLayout body,String title,String caption){
        TextView label=activity.heading(title,20);
        label.setPadding(0,activity.dp(24),0,0);
        body.addView(label);
        description(body,caption);
    }

    private TextView description(LinearLayout body,String label){
        TextView view=activity.text(label,14,MainActivity.MUTED);
        view.setPadding(0,activity.dp(5),0,activity.dp(9));
        body.addView(view);
        return view;
    }

    private void login(){
        LinearLayout body=activity.sourceScreen("qr","阿里云盘登录",this::home);
        TextView status=description(body,"正在生成二维码…");
        int ticket=activity.pageTicket();
        activity.async(ticket,() -> {
            AliyunCloud.Login session=library.cloud.startLogin();
            return new Object[]{session,qr(session.code)};
        }, result -> {
            AliyunCloud.Login session=(AliyunCloud.Login)result[0];
            status.setText("用阿里云盘 App 扫码并确认登录。可以用另一台设备扫描此页面。");
            ImageView code=new ImageView(activity);
            code.setImageBitmap((Bitmap)result[1]);
            code.setContentDescription("阿里云盘登录二维码");
            LinearLayout.LayoutParams size=new LinearLayout.LayoutParams(activity.dp(230),activity.dp(230));
            size.gravity=Gravity.CENTER_HORIZONTAL;
            size.topMargin=activity.dp(8);
            body.addView(code,size);
            Uri url=Uri.parse(session.code);
            if("https".equals(url.getScheme())&&"passport.aliyundrive.com".equals(url.getHost())){
                body.addView(activity.action("打开二维码链接",() -> {
                    try{activity.startActivity(new Intent(Intent.ACTION_VIEW,url));}
                    catch(android.content.ActivityNotFoundException error){status.setText("请用另一台设备扫码");}
                }));
            }
            body.addView(activity.action("刷新二维码",this::login));
            poll(ticket,session,status);
        }, error -> {
            status.setText(error);
            body.addView(activity.action("重试",this::login));
        });
    }

    private static Bitmap qr(String text)throws Exception {
        com.google.zxing.common.BitMatrix matrix=new QRCodeWriter().encode(text,BarcodeFormat.QR_CODE,384,384);
        int[] pixels=new int[384*384];
        for(int y=0;y<384;y++)for(int x=0;x<384;x++)pixels[y*384+x]=matrix.get(x,y)?Color.BLACK:Color.WHITE;
        return Bitmap.createBitmap(pixels,384,384,Bitmap.Config.ARGB_8888);
    }

    private void poll(int ticket,AliyunCloud.Login session,TextView status){
        activity.onPageAfter(ticket,1500,() -> activity.async(ticket,() -> {
            String state=library.cloud.poll(session);
            if(state.equals("CONFIRMED"))library.registerAccount();
            return state;
        },state -> {
            if(state.equals("CONFIRMED")){choose();return;}
            if(state.equals("EXPIRED")){status.setText("二维码已过期，请刷新");return;}
            if(state.equals("SCANED")||state.equals("SCANNED"))status.setText("已扫码，请在阿里云盘确认");
            poll(ticket,session,status);
        },status::setText));
    }

    private void choose(){
        selected.clear();
        parents.clear();
        LinearLayout body=activity.sourceScreen("folders","选择扫描文件夹",this::home);
        TextView status=description(body,"正在读取上次扫描范围…");
        activity.async(activity.pageTicket(),library::roots,roots -> {
            for(AliyunCloud.Folder folder:roots)selected.put(folder.key(),folder);
            folders();
        },status::setText);
    }

    private void folders(){
        AliyunCloud.Folder current=parents.isEmpty()?null:parents.get(parents.size()-1);
        LinearLayout body=activity.sourceScreen("folders","选择扫描文件夹",this::backFromFolders);
        description(body,current==null?"阿里云盘":"阿里云盘 / "+current.path.replace("/"," / "));
        TextView state=description(body,"正在读取文件夹…");
        LinearLayout actions=activity.row();
        body.addView(actions);
        LinearLayout rows=activity.column();
        body.addView(rows);
        TextView start=activity.chip("",true,() -> scan(new ArrayList<>(selected.values()),null,0));
        activity.sourceFooter(start);
        int ticket=activity.pageTicket();
        Runnable update=() -> {
            start.setText("扫描所选文件夹 · "+selected.size());
            start.setEnabled(!selected.isEmpty());
            start.setAlpha(selected.isEmpty()?.55f:1f);
        };
        update.run();
        activity.async(ticket,() -> {
            if(current==null)return library.cloud.drives();
            List<AliyunCloud.Folder> directories=new ArrayList<>();
            for(AliyunCloud.File file:library.cloud.list(current))if(file.directory)directories.add(file.child());
            return directories;
        },children -> {
            state.setText(children.isEmpty()?"没有子文件夹，选中当前文件夹即可扫描里面的视频。":"勾选目录后会扫描其中的子文件夹。");
            List<CheckBox> boxes=new ArrayList<>();
            if(current!=null)boxes.add(folderRow(rows,current,"扫描当前文件夹",false,update));
            for(AliyunCloud.Folder child:children)boxes.add(folderRow(rows,child,
                    child.path.substring(child.path.lastIndexOf('/')+1),true,update));
            if(!boxes.isEmpty())actions.addView(activity.action(current==null?"全选网盘":boxes.size()>1?"全选子文件夹":"选中当前文件夹",() -> {
                if(current!=null&&boxes.size()>1)boxes.get(0).setChecked(false);
                for(int i=current!=null&&boxes.size()>1?1:0;i<boxes.size();i++)boxes.get(i).setChecked(true);
            }));
            actions.addView(activity.action("清空选择",() -> {
                selected.clear();
                for(CheckBox box:boxes)box.setChecked(false);
                update.run();
            }));
        },error -> {
            state.setText(error);
            actions.addView(activity.action("重试",this::folders));
        });
    }

    private CheckBox folderRow(LinearLayout rows,AliyunCloud.Folder folder,String label,boolean browse,Runnable update){
        LinearLayout row=activity.row();
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(activity.dp(48));
        CheckBox check=new CheckBox(activity);
        check.setButtonTintList(ColorStateList.valueOf(MainActivity.ACCENT));
        check.setContentDescription("扫描 "+folder.path);
        check.setMinWidth(activity.dp(48));
        check.setChecked(selected.containsKey(folder.key()));
        check.setOnCheckedChangeListener((button,on) -> {
            if(on)selected.put(folder.key(),folder);
            else selected.remove(folder.key());
            update.run();
        });
        row.addView(check);
        TextView name=activity.text(label,15,MainActivity.FG);
        name.setGravity(Gravity.CENTER_VERTICAL);
        name.setMinHeight(activity.dp(48));
        name.setOnClickListener(view -> {
            if(browse){parents.add(folder);folders();}
            else check.setChecked(!check.isChecked());
        });
        name.setFocusable(true);
        row.addView(name,new LinearLayout.LayoutParams(0,-2,1));
        if(browse)row.addView(activity.action("打开",() -> {parents.add(folder);folders();}));
        rows.addView(row);
        View divider=new View(activity);
        divider.setBackgroundColor(MainActivity.PANEL);
        rows.addView(divider,new LinearLayout.LayoutParams(-1,activity.dp(1)));
        return check;
    }

    void backFromFolders(){
        if(parents.isEmpty())home();
        else {parents.remove(parents.size()-1);folders();}
    }

    private void pickPhone(){
        Intent picker=new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        picker.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION|Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        try{activity.startActivityForResult(picker,PHONE_FOLDER);}
        catch(android.content.ActivityNotFoundException error){
            new AlertDialog.Builder(activity).setMessage("系统没有可用的文件夹选择器").setPositiveButton("确定",null).show();
        }
    }

    void phoneFolder(Intent result){
        if(result!=null&&result.getData()!=null)
            scan(null,result.getData(),result.getFlags()&Intent.FLAG_GRANT_READ_URI_PERMISSION);
    }

    boolean isScanning(){return scanning;}

    private void scan(List<AliyunCloud.Folder> cloud,Uri phone,int permission){
        if(scanning)return;
        LinearLayout body=activity.sourceScreen("scan","扫描媒体",null);
        TextView status=description(body,"正在读取所选目录…");
        int ticket=activity.pageTicket();
        scanning=true;
        activity.async(ticket,() -> {
            StandaloneLibrary.OnScan progress=(folders,videos,path) -> activity.postOnPage(ticket,() ->
                    status.setText("已读取 "+folders+" 个目录 · "+videos+" 个视频"+(path.isEmpty()?"":"\n"+path)));
            if(phone!=null){
                if(permission!=0)activity.getContentResolver().takePersistableUriPermission(phone,permission);
                library.scanPhone(phone,progress);
            }else library.scanCloud(cloud,progress);
            return true;
        },result -> {
            scanning=false;
            activity.clearArtwork();
            activity.queueMetadata();
            body.addView(activity.chip("打开手机影库",true,activity::openPhoneLibrary));
            body.addView(activity.action("返回存储源",this::home));
        },error -> {
            scanning=false;
            status.setText(error);
            body.addView(activity.chip("返回存储源",true,this::home));
        });
    }
}

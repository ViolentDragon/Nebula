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

    void home() {
        LinearLayout body = activity.sourceScreen("sources", "影库管理", activity::openPhoneLibrary);
        heading(body, "连接与存储");
        LinearLayout storage = activity.group(body);
        storage.addView(activity.heading("阿里云盘", 17));
        TextView cloudStatus = description(storage, "正在读取登录状态…");
        cloudStatus.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        TextView connect = activity.chip("正在读取…", true, () -> {});
        connect.setEnabled(false);
        storage.addView(connect);
        TextView relogin = activity.action("重新登录", this::login);
        relogin.setVisibility(View.GONE);
        storage.addView(relogin);
        activity.divider(storage);
        rowLink(storage, "手机文件夹", library.phoneFolder().isEmpty() ? "添加手机中的视频" : "已设置扫描目录",
                R.drawable.nav_phone, this::pickPhone);
        if (!library.phoneFolder().isEmpty()) rowLink(storage, "重新扫描手机文件夹", "刷新已加入的媒体",
                R.drawable.nav_sources, () -> scan(null, Uri.parse(library.phoneFolder()), 0));
        activity.divider(storage);
        rowLink(storage, "在线片源", "搜索内置点播源", R.drawable.nav_search, () -> online(""));
        int ticket = activity.pageTicket();
        activity.async(ticket, () -> library.cloud.name(), name -> {
            cloudStatus.setText(name.isEmpty() ? "登录后选择扫描目录" : "已登录 · " + name);
            connect.setText(name.isEmpty() ? "扫码登录" : "管理扫描文件夹");
            connect.setEnabled(true);
            connect.setOnClickListener(v -> { if (name.isEmpty()) login(); else choose(); });
            if (!name.isEmpty()) relogin.setVisibility(View.VISIBLE);
        }, error -> {
            cloudStatus.setText(error);
            connect.setText("重试");
            connect.setEnabled(true);
            connect.setOnClickListener(v -> home());
        });

        heading(body, "画质与影片资料");
        LinearLayout playback = activity.group(body);
        CheckBox hd = settingSwitch("自动查找高清线路", library.autoHdScrape());
        hd.setOnCheckedChangeListener((button, value) -> library.setAutoHdScrape(value));
        playback.addView(hd);
        description(playback, "播放低清源时自动核验更高清的可用片源。");
        activity.divider(playback);
        CheckBox anime = settingSwitch("Anime4K 动漫画质增强", library.anime4kEnhancement());
        anime.setOnCheckedChangeListener((button, value) -> library.setAnime4kEnhancement(value));
        playback.addView(anime);
        description(playback, "在线播放默认 1080p，在播放页选择 2K 或 4K。");
        activity.divider(playback);
        rowLink(playback, "影片资料刮削", "TMDB 海报、简介和评分", R.drawable.nav_sources, this::metadata);

        heading(body, "手机同步");
        LinearLayout desktop = activity.group(body);
        rowLink(desktop, "连接电脑影库", "浏览同一局域网内的电脑影库", R.drawable.nav_library, activity::openDesktopPair);
    }

    private void heading(LinearLayout parent, String label) {
        TextView title = activity.heading(label, 19);
        title.setPadding(0, activity.dp(5), 0, activity.dp(10));
        parent.addView(title);
    }

    private void rowLink(LinearLayout parent, String title, String caption, int resource, Runnable click) {
        LinearLayout row = activity.row();
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setMinimumHeight(activity.dp(64));
        row.setPadding(0, activity.dp(9), 0, activity.dp(9));
        ImageView icon = new ImageView(activity);
        icon.setImageDrawable(activity.icon(resource, MainActivity.ACCENT, 22));
        icon.setBackground(activity.shape(MainActivity.ACCENT_FILL, 12));
        icon.setPadding(activity.dp(10), activity.dp(10), activity.dp(10), activity.dp(10));
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(icon, new LinearLayout.LayoutParams(activity.dp(42), activity.dp(42)));
        LinearLayout labels = activity.column();
        labels.setPadding(activity.dp(12), 0, activity.dp(8), 0);
        labels.addView(activity.heading(title, 16));
        labels.addView(activity.text(caption, 12, MainActivity.MUTED));
        row.addView(labels, new LinearLayout.LayoutParams(0, -2, 1));
        ImageView arrow = new ImageView(activity);
        arrow.setImageDrawable(activity.icon(R.drawable.nav_forward, MainActivity.MUTED, 20));
        arrow.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        row.addView(arrow, new LinearLayout.LayoutParams(activity.dp(24), activity.dp(24)));
        row.setForeground(new android.graphics.drawable.RippleDrawable(ColorStateList.valueOf(MainActivity.RIPPLE), null, activity.shape(Color.WHITE, 10)));
        row.setContentDescription(title + "，" + caption);
        row.setFocusable(true);
        row.setOnClickListener(v -> click.run());
        parent.addView(row);
    }

    private CheckBox settingSwitch(String label, boolean checked) {
        CheckBox control = new CheckBox(activity);
        control.setText(label);
        control.setTextColor(MainActivity.FG);
        control.setTextSize(15);
        control.setButtonTintList(ColorStateList.valueOf(MainActivity.ACCENT));
        control.setMinHeight(activity.dp(48));
        control.setChecked(checked);
        return control;
    }

    void online(String initial) {
        LinearLayout body = activity.sourceScreen("online", "在线片源", activity::openPhoneLibrary);
        LinearLayout searchPanel = activity.group(body);
        searchPanel.addView(activity.heading("查找影片", 21));
        description(searchPanel, "从内置点播源搜索电影、电视剧和动漫。");
        android.widget.EditText input = activity.input("输入片名或剧名", initial);
        input.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH);
        input.setBackground(activity.outlined(MainActivity.RAISED, 22));
        input.setCompoundDrawablesRelative(activity.icon(R.drawable.nav_search, MainActivity.MUTED, 20), null, null, null);
        input.setCompoundDrawablePadding(activity.dp(8));
        searchPanel.addView(input);
        TextView status = description(body, "搜索结果");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        LinearLayout results = activity.column();
        int page = activity.pageTicket();
        int[] revision = {0};
        boolean[] busy = {false};
        List<TextView> actions = new ArrayList<>();
        TextView[] searchButton = new TextView[1];
        Runnable search = () -> {
            if (busy[0]) return;
            String query = input.getText().toString().trim();
            if (query.isEmpty()) { input.setError("请输入片名"); return; }
            android.view.inputmethod.InputMethodManager keyboard = activity.getSystemService(android.view.inputmethod.InputMethodManager.class);
            if (keyboard != null) keyboard.hideSoftInputFromWindow(input.getWindowToken(), 0);
            int request = ++revision[0];
            busy[0] = true;
            searchButton[0].setEnabled(false);
            searchButton[0].setText("搜索中…");
            for (TextView action : actions) action.setEnabled(false);
            status.setText("正在搜索在线片源…");
            activity.async(page, () -> library.online.search(query), response -> {
                if (request != revision[0]) return;
                busy[0] = false;
                searchButton[0].setText("搜索");
                searchButton[0].setEnabled(true);
                results.removeAllViews();
                actions.clear();
                Map<String,List<OnlineCatalog.Hit>> works = new LinkedHashMap<>();
                for (OnlineCatalog.Hit hit : response.hits) {
                    String key = java.text.Normalizer.normalize(hit.title, java.text.Normalizer.Form.NFKC).trim()
                            + "|" + hit.year + "|" + hit.section;
                    List<OnlineCatalog.Hit> routes = works.get(key);
                    if (routes == null) { routes = new ArrayList<>(); works.put(key, routes); }
                    routes.add(hit);
                }
                status.setText(works.isEmpty() ? "暂未找到匹配的片源" :
                        "找到 " + activity.count(works.size()) + " 部作品 · " + activity.count(response.hits.size()) + " 条线路");
                if (response.unavailable > 0) status.append(" · " + response.unavailable + " 个片源暂时无法连接");
                for (List<OnlineCatalog.Hit> routes : works.values()) {
                    OnlineCatalog.Hit first = routes.get(0);
                    LinearLayout card = activity.group(results);
                    card.addView(activity.heading(first.title, 18));
                    description(card, (first.year > 0 ? first.year + " · " : "") + "在线 · " + activity.count(routes.size()) + " 条线路");
                    for (OnlineCatalog.Hit hit : routes) {
                        activity.divider(card);
                        final String label = hit.provider.name + (hit.remark.isEmpty() ? "" : " · " + hit.remark);
                        TextView route = activity.action(label, () -> {});
                        route.setTextColor(MainActivity.FG);
                        route.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
                        route.setCompoundDrawablesRelative(null, null, activity.icon(R.drawable.nav_forward, MainActivity.ACCENT, 18), null);
                        route.setCompoundDrawablePadding(activity.dp(8));
                        route.setContentDescription("打开 " + hit.title + "，" + label);
                        route.setOnClickListener(v -> {
                            if (busy[0]) return;
                            int choice = ++revision[0];
                            busy[0] = true;
                            searchButton[0].setEnabled(false);
                            for (TextView action : actions) action.setEnabled(false);
                            route.setText("正在读取分集…");
                            status.setText("正在加入手机影库…");
                            activity.async(page, () -> library.importOnline(hit), item -> {
                                activity.queueMetadata();
                                if (choice == revision[0]) activity.openOnlineItem(item);
                            }, message -> {
                                if (choice != revision[0]) return;
                                busy[0] = false;
                                searchButton[0].setEnabled(true);
                                for (TextView action : actions) action.setEnabled(true);
                                route.setText(label);
                                status.setText(message);
                            });
                        });
                        actions.add(route);
                        card.addView(route, new LinearLayout.LayoutParams(-1, -2));
                    }
                }
            }, message -> {
                if (request != revision[0]) return;
                busy[0] = false;
                searchButton[0].setText("重试搜索");
                searchButton[0].setEnabled(true);
                for (TextView action : actions) action.setEnabled(true);
                status.setText(message);
            });
        };
        searchButton[0] = activity.chip("搜索", true, search);
        LinearLayout.LayoutParams buttonSize = new LinearLayout.LayoutParams(-1, -2);
        buttonSize.topMargin = activity.dp(12);
        searchPanel.addView(searchButton[0], buttonSize);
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
        heading(body, "资料服务");
        LinearLayout service = activity.group(body);
        TextView status = description(service, "配置 TMDB 后可补全海报、简介和评分。");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        CheckBox automatic = settingSwitch("入库后自动刮削影片资料", library.autoMetadata());
        automatic.setOnCheckedChangeListener((button, checked) -> library.setAutoMetadata(checked));
        service.addView(automatic);
        android.widget.EditText credential = activity.input("TMDB 读取令牌或 v3 API Key", "");
        credential.setInputType(android.text.InputType.TYPE_CLASS_TEXT | android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD);
        credential.setHint("TMDB 读取令牌或 v3 API Key");
        credential.setTextColor(MainActivity.FG);
        credential.setHintTextColor(MainActivity.MUTED);
        service.addView(credential);
        TextView[] save = new TextView[1];
        save[0] = activity.chip("验证并保存", true, () -> {
            String secret = credential.getText().toString();
            if (secret.trim().isEmpty()) { status.setText("请填写 TMDB 凭据"); return; }
            save[0].setEnabled(false);
            save[0].setText("验证中…");
            status.setText("正在验证…");
            activity.async(page, () -> { library.metadata.configure(secret); return true; }, ok -> {
                save[0].setText("验证并保存"); save[0].setEnabled(true);
                credential.setText("");
                status.setText("TMDB 已配置");
                activity.queueMetadata();
            }, error -> { save[0].setText("重试验证"); save[0].setEnabled(true); status.setText(error); });
        });
        service.addView(save[0]);
        activity.async(page, () -> !library.metadata.credential().isEmpty(), configured -> {
            if (configured) status.setText("TMDB 已配置");
        }, status::setText);
        heading(body, "刮削任务");
        LinearLayout tasks = activity.group(body);
        tasks.addView(activity.chip("补全现有影库", true, () -> {
            if (metadataTask != null && !metadataTask.isDone()) { status.setText("正在补全影片资料…"); return; }
            status.setText("正在补全影片资料…");
            metadataTask = activity.scrapeMetadata(page, count -> {
                activity.clearArtwork();
                status.setText("完成 · 已匹配 " + count + " 部作品");
            }, status::setText);
        }));
        tasks.addView(activity.action("取消补全", () -> {
            if (metadataTask != null && metadataTask.cancel(true)) status.setText("已取消补全");
        }));
        service.addView(activity.action("移除 TMDB 凭据", () -> {
            if (metadataTask != null) metadataTask.cancel(true);
            activity.async(page, () -> { library.metadata.configure(""); return true; },
                    value -> status.setText("TMDB 凭据已移除"), status::setText);
        }));
    }

    private TextView description(LinearLayout body,String label){
        TextView view=activity.text(label,14,MainActivity.MUTED);
        view.setPadding(0,activity.dp(5),0,activity.dp(9));
        view.setLineSpacing(activity.dp(2), 1f);
        body.addView(view);
        return view;
    }

    private void login(){
        LinearLayout body=activity.sourceScreen("qr","阿里云盘登录",this::home);
        LinearLayout panel=activity.group(body);
        panel.addView(activity.heading("扫码授权", 21));
        TextView status=description(panel,"正在生成二维码…");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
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
            code.setBackground(activity.shape(Color.WHITE, 12));
            code.setPadding(activity.dp(7),activity.dp(7),activity.dp(7),activity.dp(7));
            panel.addView(code,size);
            Uri url=Uri.parse(session.code);
            if("https".equals(url.getScheme())&&"passport.aliyundrive.com".equals(url.getHost())){
                panel.addView(activity.action("打开二维码链接",() -> {
                    try{activity.startActivity(new Intent(Intent.ACTION_VIEW,url));}
                    catch(android.content.ActivityNotFoundException error){status.setText("请用另一台设备扫码");}
                }));
            }
            panel.addView(activity.chip("刷新二维码",false,this::login));
            poll(ticket,session,status);
        }, error -> {
            status.setText(error);
            panel.addView(activity.chip("重试",true,this::login));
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
        check.setMinHeight(activity.dp(48));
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
        LinearLayout progressPanel=activity.group(body);
        progressPanel.addView(activity.heading("正在扫描媒体", 22));
        TextView status=description(progressPanel,"正在读取所选目录…");
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        android.widget.ProgressBar scanIndicator=new android.widget.ProgressBar(activity,null,android.R.attr.progressBarStyleHorizontal);
        scanIndicator.setIndeterminate(true);
        scanIndicator.setIndeterminateTintList(ColorStateList.valueOf(MainActivity.ACCENT));
        progressPanel.addView(scanIndicator,new LinearLayout.LayoutParams(-1,activity.dp(5)));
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
            scanIndicator.setVisibility(View.GONE);
            status.setText("扫描完成，已更新影库");
            activity.clearArtwork();
            activity.queueMetadata();
            body.addView(activity.chip("打开手机影库",true,activity::openPhoneLibrary));
            body.addView(activity.action("返回存储源",this::home));
        },error -> {
            scanning=false;
            scanIndicator.setVisibility(View.GONE);
            status.setText(error);
            body.addView(activity.chip("返回存储源",true,this::home));
        });
    }
}

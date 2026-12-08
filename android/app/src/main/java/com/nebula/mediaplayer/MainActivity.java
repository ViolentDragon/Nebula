package com.nebula.mediaplayer;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.res.Configuration;
import android.content.res.ColorStateList;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.Editable;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
import android.util.LruCache;
import android.view.Gravity;
import android.view.View;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    interface Result<T> { void accept(T value); }

    static final int BG = 0xff0c1322, PANEL = 0xff172136, PLAYER = 0xff101726;
    static final int FG = 0xfff4f7ff, MUTED = 0xffabb9d4, ACCENT = 0xffa1bfff;
    private static final int BORDER = 0xff2f3f5e;
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private final ExecutorService mediaWork = Executors.newSingleThreadExecutor();
    private final ExecutorService metadataWork = Executors.newSingleThreadExecutor();
    private final ExecutorService imageWork = Executors.newFixedThreadPool(3);
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final LruCache<String, Bitmap> covers = new LruCache<String, Bitmap>(18 * 1024 * 1024) {
        @Override protected int sizeOf(String key, Bitmap image) { return image.getByteCount(); }
    };
    private PairingStore store;
    private volatile LibraryClient client;
    private StandaloneLibrary phoneLibrary;
    private SourcePages sources;
    private JSONArray genres = new JSONArray();
    private String screen = "catalog", section = "", search = "", genre = "";
    private LinearLayout root, grid, watchHeader, episodePanel;
    private ScrollView catalogScroll, episodeScroll;
    private TextView status, more;
    private int generation, request, offset, restoreScroll, season;
    private boolean full, visible, loading;
    private PhonePlayer watch;
    private JSONObject activeEpisode, resume;
    private Map<Integer, List<JSONObject>> seasons = new TreeMap<>();
    private final List<JSONObject> cards = new ArrayList<>();
    private Runnable searchDelay;

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        getWindow().setStatusBarColor(BG);
        getWindow().setNavigationBarColor(BG);
        setVolumeControlStream(android.media.AudioManager.STREAM_MUSIC);
        store = new PairingStore(this);
        phoneLibrary = new StandaloneLibrary(this);
        sources = new SourcePages(this, phoneLibrary);
        client = phoneLibrary;
        genres = phoneGenres();
        String code = invite(getIntent());
        if (code.isEmpty()) catalogPage(0);
        else pairPage(code);
    }

    private String invite(Intent intent) {
        String value = intent != null && Intent.ACTION_VIEW.equals(intent.getAction()) ? intent.getDataString() : null;
        return value != null && value.startsWith("nebula://pair/") && value.length() < 2048 ? value : "";
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String code = invite(intent);
        if (!code.isEmpty() && !sources.isScanning()) { closeWatch(); pairPage(code); }
    }

    @Override protected void onStart() { super.onStart(); visible = true; }

    @Override protected void onStop() {
        visible = false;
        if (watch != null) watch.pause();
        super.onStop();
    }

    @Override protected void onDestroy() {
        closeWatch();
        ui.removeCallbacksAndMessages(null);
        work.shutdownNow();
        imageWork.shutdownNow();
        mediaWork.shutdown();
        metadataWork.shutdownNow();
        super.onDestroy();
    }

    @Override public void onBackPressed() {
        if (full) setFullscreen(false);
        else if (watch != null) { closeWatch(); catalogPage(restoreScroll); }
        else if (screen.equals("detail")) catalogPage(restoreScroll);
        else if (sources.isScanning()) return;
        else if (screen.equals("folders")) sources.backFromFolders();
        else if (screen.equals("qr") || screen.equals("pair")) sources.home();
        else if (!screen.equals("catalog")) openPhoneLibrary();
        else if (client != phoneLibrary) openPhoneLibrary();
        else super.onBackPressed();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        if (watch != null) sizePlayer();
        else if (screen.equals("catalog") && !cards.isEmpty()) drawCards();
    }

    boolean isVisible() { return visible; }
    int dp(float value) { return Math.round(value * getResources().getDisplayMetrics().density); }
    LinearLayout row() { return new LinearLayout(this); }
    LinearLayout column() { LinearLayout box = row(); box.setOrientation(LinearLayout.VERTICAL); return box; }
    TextView text(String value, float size, int color) {
        TextView view = new TextView(this);
        view.setText(value); view.setTextColor(color); view.setTextSize(size);
        return view;
    }

    TextView action(String value, Runnable click) {
        TextView view = text(value, 13, ACCENT);
        view.setGravity(Gravity.CENTER);
        view.setMinHeight(dp(44));
        view.setPadding(dp(9), dp(5), dp(9), dp(5));
        view.setFocusable(true);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x288fb4ff), null, shape(Color.WHITE, 11)));
        view.setOnClickListener(v -> click.run());
        return view;
    }

    TextView chip(String value, boolean active, Runnable click) {
        TextView view = action(value, click);
        view.setPadding(dp(11), dp(6), dp(11), dp(6));
        view.setTextColor(active ? 0xff12203a : FG);
        view.setSelected(active);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(0x30ffffff), shape(active ? ACCENT : PANEL, 12), null));
        return view;
    }

    private GradientDrawable shape(int fill, int radius) {
        GradientDrawable shape = new GradientDrawable();
        shape.setColor(fill);
        shape.setCornerRadius(dp(radius));
        if (fill != Color.WHITE) shape.setStroke(dp(1), BORDER);
        return shape;
    }

    TextView heading(String value, int size) {
        TextView view = text(value, size, FG);
        view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        return view;
    }

    private void start(String name) {
        screen = name;
        generation++;
        if (searchDelay != null) ui.removeCallbacks(searchDelay);
        root = column();
        root.setBackgroundColor(BG);
        setContentView(root);
    }

    private LinearLayout toolbar(String title, String button, Runnable click) {
        LinearLayout bar = row();
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(16), dp(6), dp(9), dp(6));
        TextView name = heading(title, 21);
        name.setMaxLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        bar.addView(name, new LinearLayout.LayoutParams(0, -2, 1));
        if (click != null) bar.addView(action(button, click));
        return bar;
    }

    private LinearLayout scrollBody(ScrollView scroll, LinearLayout parent) {
        parent.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        LinearLayout content = column();
        content.setPadding(dp(16), dp(8), dp(16), dp(15));
        scroll.addView(content);
        return content;
    }

    private LinearLayout rail(LinearLayout parent) {
        HorizontalScrollView scroll = new HorizontalScrollView(this);
        scroll.setHorizontalScrollBarEnabled(false);
        LinearLayout tabs = row();
        tabs.setPadding(dp(12), dp(3), dp(12), dp(3));
        scroll.addView(tabs);
        parent.addView(scroll);
        return tabs;
    }

    private void addChip(LinearLayout row, String name, boolean active, Runnable click) {
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-2, -2);
        size.setMarginEnd(dp(7));
        row.addView(chip(name, active, click), size);
    }

    private EditText input(String hint, String value) {
        EditText field = new EditText(this);
        field.setSingleLine();
        field.setHint(hint);
        field.setText(value);
        field.setTextColor(FG);
        field.setHintTextColor(MUTED);
        field.setTextSize(15);
        field.setPadding(dp(12), dp(10), dp(12), dp(10));
        field.setBackground(shape(PANEL, 12));
        field.setMinHeight(dp(48));
        return field;
    }

    @Override protected void onActivityResult(int requestCode,int resultCode,Intent data) {
        super.onActivityResult(requestCode,resultCode,data);
        if(requestCode==SourcePages.PHONE_FOLDER&&resultCode==RESULT_OK)sources.phoneFolder(data);
    }

    LinearLayout sourceScreen(String name,String title,Runnable back) {
        start(name);
        root.addView(toolbar(title,"返回",back));
        return scrollBody(new ScrollView(this),root);
    }

    void sourceFooter(TextView button) {
        LinearLayout.LayoutParams size=new LinearLayout.LayoutParams(-1,-2);
        size.setMargins(dp(16),dp(6),dp(16),dp(12));
        root.addView(button,size);
    }

    int pageTicket(){return generation;}

    void onPageAfter(int ticket,long delay,Runnable task) {
        ui.postDelayed(() -> {if(ticket==generation&&!isDestroyed())task.run();},delay);
    }

    void postOnPage(int ticket,Runnable task){onPageAfter(ticket,0,task);}

    void clearArtwork(){covers.evictAll();}

    private static JSONArray phoneGenres() {
        JSONArray result=new JSONArray();
        for(String tag:MediaNames.GENRES)result.put(tag);
        return result;
    }

    void openPhoneLibrary() {
        if(client!=phoneLibrary)clearArtwork();
        client=phoneLibrary;
        genres=phoneGenres();
        section=""; search=""; genre="";
        catalogPage(0);
    }

    void openDesktopPair() {
        pairPage("");
    }

    private void pairPage(String code) {
        start("pair");
        root.addView(toolbar("电脑影库", "取消", sources::home));
        LinearLayout body = scrollBody(new ScrollView(this), root);
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.nebula);
        body.addView(mark, new LinearLayout.LayoutParams(dp(54), dp(54)));
        TextView title = heading("连接电脑影库", 28);
        title.setPadding(0, dp(14), 0, dp(6));
        body.addView(title);
        body.addView(text("电脑和手机连接同一局域网。在桌面版的「设置 → 手机同步」开启同步，再粘贴配对码。", 15, MUTED));
        EditText entry = input("粘贴配对码", code);
        entry.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        LinearLayout.LayoutParams fieldSize = new LinearLayout.LayoutParams(-1, -2);
        fieldSize.topMargin = dp(18);
        body.addView(entry, fieldSize);
        body.addView(action("连接电脑", () -> {
            String value = entry.getText().toString().trim();
            if (value.isEmpty()) { entry.setError("请输入配对码"); return; }
            InputMethodManager keyboard = getSystemService(InputMethodManager.class);
            if (keyboard != null) keyboard.hideSoftInputFromWindow(entry.getWindowToken(), 0);
            try { connect(new SyncClient(value), value); }
            catch (Exception error) { status.setText(error.getMessage()); }
        }));
        status = text("", 14, ACCENT);
        body.addView(status);
        if (code.isEmpty()) async(generation, store::read, saved -> {
            if (saved.isEmpty()) return;
            body.addView(action("连接已配对的电脑", () -> {
                try { connect(new SyncClient(saved), null); }
                catch (Exception error) { status.setText(error.getMessage()); }
            }));
            body.addView(action("解除手机配对", () -> new AlertDialog.Builder(this)
                    .setTitle("解除这台手机的配对？").setNegativeButton("取消", null)
                    .setPositiveButton("解除配对", (dialog, button) -> { store.clear(); openPhoneLibrary(); }).show()));
        }, status::setText);
    }

    private void connect(SyncClient candidate, String code) {
        status.setText("正在连接电脑…");
        async(++generation, () -> {
            JSONObject info = candidate.get("/v1/info");
            if (code != null) store.write(code);
            return info;
        }, info -> {
            client = candidate;
            JSONArray available = info.optJSONArray("genres");
            genres = available != null ? available : new JSONArray();
            covers.evictAll();
            section = ""; search = ""; genre = "";
            catalogPage(0);
        }, status::setText);
    }

    private void catalogPage(int restore) {
        start("catalog");
        root.addView(client == phoneLibrary ? toolbar("星云影库", "存储源", sources::home)
                : toolbar("电脑影库", "返回手机影库", this::openPhoneLibrary));
        LinearLayout tabs = rail(root);
        String[][] groups = {{"", "首页"}, {"movie", "电影"}, {"tv", "电视剧"}, {"anime", "动漫"}, {"continue", "继续观看"}};
        for (String[] item : groups) addChip(tabs, item[1], section.equals(item[0]), () -> {
            section = item[0]; search = ""; genre = ""; catalogPage(0);
        });
        if (client == phoneLibrary) addChip(tabs, "在线片源", false, () -> sources.online(search));
        if (!section.equals("continue")) {
            EditText box = input("搜索片名、剧名", search);
            LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-1, -2);
            size.setMargins(dp(16), dp(6), dp(16), dp(4));
            root.addView(box, size);
            box.addTextChangedListener(new TextWatcher() {
                @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) { }
                @Override public void onTextChanged(CharSequence s, int start, int before, int count) {
                    search = s.toString().trim();
                    request++;
                    if (searchDelay != null) ui.removeCallbacks(searchDelay);
                    searchDelay = () -> loadCards(false, 0);
                    ui.postDelayed(searchDelay, 230);
                }
                @Override public void afterTextChanged(Editable e) { }
            });
            LinearLayout filters = rail(root);
            addChip(filters, "全部题材", genre.isEmpty(), () -> { genre = ""; catalogPage(0); });
            for (int i = 0; i < genres.length(); i++) {
                String tag = genres.optString(i);
                addChip(filters, tag, genre.equals(tag), () -> { genre = tag; catalogPage(0); });
            }
        }
        catalogScroll = new ScrollView(this);
        LinearLayout body = scrollBody(catalogScroll, root);
        status = text("", 14, MUTED);
        status.setPadding(0, 0, 0, dp(7));
        body.addView(status);
        grid = column();
        body.addView(grid);
        more = action("加载更多", () -> loadCards(true, 0));
        more.setVisibility(View.GONE);
        body.addView(more);
        loadCards(false, restore);
    }

    private void loadCards(boolean append, int restore) {
        if (!screen.equals("catalog") || (append && loading)) return;
        int current = ++request;
        loading = true;
        if (!append) { offset = 0; cards.clear(); grid.removeAllViews(); }
        status.setText("正在读取影库…");
        more.setVisibility(View.GONE);
        String route = section.equals("continue") ? "/v1/continue" : "/v1/catalog?section=" + SyncClient.query(section)
                + "&genre=" + SyncClient.query(genre) + "&search=" + SyncClient.query(search) + "&offset=" + offset;
        LibraryClient connected = client;
        async(generation, () -> connected.get(route), data -> {
            if (current != request) return;
            loading = false;
            JSONArray entries = data.optJSONArray("items");
            if (entries != null) for (int i = 0; i < entries.length(); i++) {
                JSONObject item = entries.optJSONObject(i);
                if (item != null) cards.add(item);
                offset++;
            }
            int total = data.optInt("total", cards.size());
            boolean emptyHome = total == 0 && connected == phoneLibrary && section.isEmpty() && search.isEmpty() && genre.isEmpty();
            status.setText(emptyHome ? "选择阿里云盘或手机文件夹，建立手机影库。"
                    : total == 0 ? (section.equals("continue") ? "还没有续播记录" : "没有找到作品") : total + " 部作品");
            int scroll = append ? catalogScroll.getScrollY() : restore;
            drawCards();
            more.setText("加载更多");
            more.setOnClickListener(v -> loadCards(true, 0));
            if (emptyHome) {
                more.setText("选择存储源");
                more.setOnClickListener(v -> sources.home());
            }
            more.setVisibility(emptyHome || offset < total ? View.VISIBLE : View.GONE);
            if (scroll > 0) catalogScroll.post(() -> { if (current == request) catalogScroll.scrollTo(0, scroll); });
        }, error -> {
            if (current != request) return;
            loading = false;
            status.setText(error);
            more.setText("重试");
            more.setOnClickListener(v -> catalogPage(restore));
            more.setVisibility(View.VISIBLE);
        });
    }

    private void drawCards() {
        grid.removeAllViews();
        int width = getResources().getConfiguration().screenWidthDp;
        int columns = width >= 600 ? 3 : 2;
        int height = Math.max(95, (width - 42) / columns * 9 / 14);
        for (int i = 0; i < cards.size(); i += columns) {
            LinearLayout line = row();
            LinearLayout.LayoutParams lineSize = new LinearLayout.LayoutParams(-1, -2);
            lineSize.bottomMargin = dp(10);
            grid.addView(line, lineSize);
            for (int j = 0; j < columns; j++) {
                LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(0, -2, 1);
                if (j + 1 < columns) size.setMarginEnd(dp(10));
                if (i + j >= cards.size()) { line.addView(new View(this), size); continue; }
                JSONObject item = cards.get(i + j);
                line.addView(card(item, height), size);
            }
        }
    }

    private LinearLayout card(JSONObject item, int height) {
        LinearLayout card = column();
        card.setBackground(new RippleDrawable(ColorStateList.valueOf(0x308fb4ff), shape(PANEL, 13), null));
        card.setClipToOutline(true);
        card.addView(poster(item), new LinearLayout.LayoutParams(-1, dp(height)));
        LinearLayout line = column();
        line.setPadding(dp(10), dp(8), dp(10), dp(9));
        TextView title = heading(title(item), 15);
        title.setSingleLine();
        title.setEllipsize(TextUtils.TruncateAt.END);
        line.addView(title);
        String meta = item.has("position") ? "看到 " + PhonePlayer.clock(Math.round(item.optDouble("position", 0) * 1000))
                : item.has("episodeCount") ? item.optInt("seasonCount") + " 季 · " + item.optInt("episodeCount") + " 集" : type(item) + year(item);
        TextView label = text(meta, 12, MUTED);
        label.setSingleLine();
        line.addView(label);
        card.addView(line);
        card.setFocusable(true);
        card.setOnClickListener(v -> { restoreScroll = catalogScroll.getScrollY(); detailPage(item); });
        return card;
    }

    private ImageView poster(JSONObject data) {
        ImageView image = new ImageView(this);
        image.setScaleType(ImageView.ScaleType.CENTER_CROP);
        image.setBackground(new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[]{0xff233c6d, 0xff101a32}));
        String id = data.optString("artworkId", "");
        String url = data.isNull("poster") ? "" : data.optString("poster", "");
        String key = id + "|" + url;
        Bitmap hit = covers.get(key);
        if (hit != null) image.setImageBitmap(hit);
        else if (!id.isEmpty() || !url.isEmpty()) {
            LibraryClient connected = client;
            imageWork.execute(() -> {
                Bitmap bitmap = connected.artwork(id, url);
                if (bitmap != null && connected == client) {
                    covers.put(key, bitmap);
                    ui.post(() -> { if (connected == client) image.setImageBitmap(bitmap); });
                }
            });
        }
        return image;
    }


    void openOnlineItem(JSONObject item) {
        client = phoneLibrary;
        if (item.isNull("seriesKey")) {
            seasons.clear();
            play(item);
        } else detailPage(item);
    }

    private void detailPage(JSONObject item) {
        start("detail");
        seasons = new TreeMap<>();
        resume = item.has("position") ? item : null;
        root.addView(toolbar(type(item), "返回影库", () -> catalogPage(restoreScroll)));
        LinearLayout body = scrollBody(new ScrollView(this), root);
        TextView loading = text("正在读取作品…", 14, MUTED);
        body.addView(loading);
        if (item.isNull("seriesKey")) { drawDetails(body, item); return; }
        String key = item.optString("seriesKey");
        LibraryClient connected = client;
        async(generation, () -> connected.get("/v1/series?key=" + SyncClient.query(key)), data -> {
            JSONArray episodes = data.optJSONArray("items");
            if (episodes != null) for (int index = 0; index < episodes.length(); index++) {
                JSONObject ep = episodes.optJSONObject(index);
                if (ep == null) continue;
                int number = ep.optInt("season", 1);
                List<JSONObject> group = seasons.get(number);
                if (group == null) { group = new ArrayList<>(); seasons.put(number, group); }
                group.add(ep);
            }
            season = seasons.isEmpty() ? 1 : seasons.keySet().iterator().next();
            for (int number : seasons.keySet()) if (number > 0) { season = number; break; }
            int requestedSeason = item.optInt("season", -1);
            if (seasons.containsKey(requestedSeason)) season = requestedSeason;
            JSONObject summary = data.optJSONObject("summary");
            if (summary != null) drawDetails(body, summary);
        }, loading::setText);
    }

    private void drawDetails(LinearLayout body, JSONObject summary) {
        body.removeAllViews();
        ImageView cover = poster(summary);
        cover.setBackground(shape(PANEL, 15));
        cover.setClipToOutline(true);
        int coverHeight = Math.min(280, Math.max(135, (getResources().getConfiguration().screenWidthDp - 32) / 2));
        body.addView(cover, new LinearLayout.LayoutParams(-1, dp(coverHeight)));
        TextView name = heading(title(summary), 27);
        name.setPadding(0, dp(13), 0, dp(4));
        body.addView(name);
        String meta = type(summary) + year(summary);
        if (summary.has("episodeCount")) meta += " · " + summary.optInt("seasonCount") + " 季 · " + summary.optInt("episodeCount") + " 集";
        if (!summary.isNull("rating")) meta += " · " + summary.optDouble("rating");
        JSONArray tags = summary.optJSONArray("genres");
        if (tags != null) for (int i = 0; i < Math.min(tags.length(), 3); i++) meta += " · " + tags.optString(i);
        body.addView(text(meta, 13, MUTED));
        if (!summary.isNull("overview")) {
            TextView description = text(summary.optString("overview"), 15, FG);
            description.setPadding(0, dp(10), 0, 0);
            body.addView(description);
        }
        LinearLayout actions = column();
        actions.setPadding(0, dp(13), 0, 0);
        body.addView(actions);
        LinearLayout picker = column();
        body.addView(picker);
        detailActions(summary, actions, picker);
    }

    private void detailActions(JSONObject summary, LinearLayout actions, LinearLayout picker) {
        actions.removeAllViews();
        List<JSONObject> episodes = seasons.get(season);
        JSONObject item = resume != null ? resume : (episodes != null && !episodes.isEmpty() ? episodes.get(0) : summary);
        if (!item.optString("id").isEmpty()) {
            long start = resume == null ? -1 : Math.round(resume.optDouble("position", 0) * 1000);
            String label = resume != null ? "续播" + episodeSuffix(item) + " · " + PhonePlayer.clock(start)
                    : "播放" + (item.isNull("episode") ? "" : " · " + episodeLabel(item));
            actions.addView(chip(label, true, () -> play(item)), new LinearLayout.LayoutParams(-1, -2));
        }
        drawEpisodes(picker, () -> detailActions(summary, actions, picker));
    }

    private void drawEpisodes(LinearLayout target, Runnable redraw) {
        target.removeAllViews();
        if (seasons.isEmpty()) return;
        TextView heading = heading("选集", 19);
        heading.setPadding(0, dp(11), 0, dp(4));
        target.addView(heading);
        LinearLayout tabs = rail(target);
        for (Map.Entry<Integer, List<JSONObject>> entry : seasons.entrySet()) {
            int number = entry.getKey();
            addChip(tabs, (number == 0 ? "特别篇" : "第 " + number + " 季") + " · " + entry.getValue().size() + " 集",
                    season == number, () -> { season = number; redraw.run(); });
        }
        List<JSONObject> episodes = seasons.get(season);
        if (episodes == null) return;
        int columns = getResources().getConfiguration().screenWidthDp >= 600 ? 5 : 3;
        for (int i = 0; i < episodes.size(); i += columns) {
            LinearLayout line = row();
            LinearLayout.LayoutParams rowSize = new LinearLayout.LayoutParams(-1, -2);
            rowSize.topMargin = dp(5);
            target.addView(line, rowSize);
            for (int j = 0; j < columns; j++) {
                LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(0, -2, 1);
                if (j + 1 < columns) size.setMarginEnd(dp(6));
                if (i + j >= episodes.size()) { line.addView(new View(this), size); continue; }
                JSONObject item = episodes.get(i + j);
                boolean active = activeEpisode != null && item.optString("id").equals(activeEpisode.optString("id"));
                line.addView(chip(episodeLabel(item), active, () -> play(item)), size);
            }
        }
    }

    private void play(JSONObject item) {
        closeWatch();
        start("watch");
        activeEpisode = item;
        season = item.optInt("season", 1);
        watchHeader = toolbar(title(item) + episodeSuffix(item), "返回影库", () -> { closeWatch(); catalogPage(restoreScroll); });
        root.addView(watchHeader);
        LinearLayout content = column();
        root.addView(content, new LinearLayout.LayoutParams(-1, 0, 1));
        watch = new PhonePlayer(this, client, mediaWork, item);
        content.addView(watch.view);
        if (!seasons.isEmpty()) {
            episodeScroll = new ScrollView(this);
            episodePanel = scrollBody(episodeScroll, content);
            redrawWatchEpisodes();
        } else { episodeScroll = null; episodePanel = null; }
        sizePlayer();
    }

    private void redrawWatchEpisodes() {
        if (episodePanel != null) drawEpisodes(episodePanel, this::redrawWatchEpisodes);
    }

    void setFullscreen(boolean fullscreen) {
        if (watch == null) return;
        full = fullscreen;
        watch.setFullscreen(fullscreen);
        watchHeader.setVisibility(fullscreen ? View.GONE : View.VISIBLE);
        if (episodeScroll != null) episodeScroll.setVisibility(fullscreen ? View.GONE : View.VISIBLE);
        int flags = fullscreen ? View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION : 0;
        getWindow().getDecorView().setSystemUiVisibility(flags);
        setRequestedOrientation(fullscreen ? ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE : ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED);
        sizePlayer();
    }

    private void sizePlayer() {
        if (watch == null) return;
        int width = getResources().getDisplayMetrics().widthPixels;
        int height = getResources().getDisplayMetrics().heightPixels;
        watch.view.setLayoutParams(full || episodeScroll == null ? new LinearLayout.LayoutParams(-1, 0, 1)
                : new LinearLayout.LayoutParams(-1, Math.min(width * 9 / 16 + dp(75), height * 2 / 3)));
    }

    private void closeWatch() {
        if (watch == null) return;
        if (full) setFullscreen(false);
        watch.close();
        watch = null;
        activeEpisode = null;
    }

    void queueMetadata() {
        if (!phoneLibrary.autoMetadata()) return;
        metadataWork.submit(() -> {
            try {
                if (phoneLibrary.scrapeMetadata(false) > 0) ui.post(this::clearArtwork);
            } catch (Exception error) {
                android.util.Log.d("Nebula", "Automatic TMDB scan did not complete");
            }
        });
    }

    java.util.concurrent.Future<?> scrapeMetadata(int ticket, Result<Integer> success, Result<String> failure) {
        return asyncOn(metadataWork, ticket, () -> phoneLibrary.scrapeMetadata(true), success, failure);
    }

    <T> void async(int ticket, Callable<T> task, Result<T> success, Result<String> failure) {
        asyncOn(work, ticket, task, success, failure);
    }

    private <T> java.util.concurrent.Future<?> asyncOn(ExecutorService executor, int ticket, Callable<T> task,
            Result<T> success, Result<String> failure) {
        return executor.submit(() -> {
            try {
                T result = task.call();
                ui.post(() -> { if (ticket == generation && !isDestroyed()) success.accept(result); });
            } catch (InterruptedException cancelled) {
                Thread.currentThread().interrupt();
            } catch (Exception error) {
                String message = error.getMessage() == null ? "暂时无法读取影库" : error.getMessage();
                ui.post(() -> { if (ticket == generation && !isDestroyed()) failure.accept(message); });
            }
        });
    }

    static String title(JSONObject item) { return item.optString("title", "未知作品"); }

    static String episodeSuffix(JSONObject item) {
        if (item.isNull("episode")) return "";
        int season = item.optInt("season", 1);
        return " · " + (season == 0 ? "特别篇" : "第 " + season + " 季") + " · " + episodeLabel(item);
    }

    private static String episodeLabel(JSONObject item) {
        int first = item.optInt("episode", 1), last = item.optInt("episodeEnd", first);
        return "第 " + first + (last > first ? "–" + last : "") + " 集";
    }

    private static String type(JSONObject item) {
        switch (item.optString("section")) {
            case "tv": return "电视剧";
            case "anime": return "动漫";
            default: return "电影";
        }
    }

    private static String year(JSONObject item) { return item.isNull("year") ? "" : " · " + item.optInt("year"); }
}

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
import android.graphics.drawable.Drawable;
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
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.ArrayList;
import java.util.List;
import java.text.NumberFormat;
import java.util.Map;
import java.util.TreeMap;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

public final class MainActivity extends Activity {
    interface Result<T> { void accept(T value); }

    // Midnight Cinema. Warm ink-black surfaces and champagne-gold selection.
    // 16dp gutters, 8dp spacing, 14–18dp artwork corners; touch targets at least 48dp.
    static final int BG = 0xff0e0d0c, PANEL = 0xff191714, RAISED = 0xff211e1a, PLAYER = 0xff100e0b;
    static final int FG = 0xfff7f1e7, MUTED = 0xffaaa296, ACCENT = 0xffe8bd76;
    static final int ACCENT_LIGHT = 0xfff5dba9, ACCENT_INK = 0xff24190b, BORDER = 0xff3d372e;
    static final int ACCENT_FILL = 0xff332a1c, RIPPLE = 0x30f5dba9;
    static final int GOOD = 0xffa9d3b3, BAD = 0xfff1a99f;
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
    private LinearLayout root, grid, watchHeader, episodePanel, spotlight;
    private ScrollView catalogScroll, episodeScroll;
    private TextView status, more;
    private int generation, request, offset, restoreScroll, season;
    private boolean full, visible, loading, episodeDescending = true;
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
        if (watch != null) { watch.layoutForWidth(); sizePlayer(); }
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
        Button view = new Button(this);
        view.setText(value);
        view.setTextColor(actionColors(ACCENT_LIGHT));
        view.setTextSize(14);
        view.setAllCaps(false);
        view.setTypeface(Typeface.DEFAULT, Typeface.NORMAL);
        view.setGravity(Gravity.CENTER);
        view.setMinHeight(dp(48));
        view.setMinimumHeight(dp(48));
        view.setMinWidth(dp(48));
        view.setMinimumWidth(dp(48));
        view.setPadding(dp(8), dp(7), dp(8), dp(7));
        view.setStateListAnimator(null);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(RIPPLE), null, shape(Color.WHITE, 10)));
        view.setOnClickListener(v -> click.run());
        return view;
    }

    TextView chip(String value, boolean active, Runnable click) {
        TextView view = action(value, click);
        view.setPadding(dp(12), dp(7), dp(12), dp(7));
        view.setTextColor(actionColors(active ? ACCENT_INK : FG));
        view.setSelected(active);
        view.setBackground(new RippleDrawable(ColorStateList.valueOf(active ? 0x2827150e : RIPPLE),
                active ? shape(ACCENT, 24) : outlined(PANEL, 24), null));
        return view;
    }

    private ColorStateList actionColors(int color) {
        return new ColorStateList(new int[][]{new int[]{-android.R.attr.state_enabled}, new int[]{}},
                new int[]{0xff7b7366, color});
    }

    GradientDrawable shape(int fill, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(fill);
        drawable.setCornerRadius(dp(radius));
        return drawable;
    }

    GradientDrawable outlined(int fill, int radius) {
        GradientDrawable drawable = shape(fill, radius);
        drawable.setStroke(dp(1), BORDER);
        return drawable;
    }

    LinearLayout group(LinearLayout parent) {
        LinearLayout panel = column();
        panel.setPadding(dp(16), dp(16), dp(16), dp(14));
        panel.setBackground(outlined(PANEL, 16));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(16);
        parent.addView(panel, params);
        return panel;
    }

    String count(int value) { return NumberFormat.getIntegerInstance().format(value); }

    TextView heading(String value, int size) {
        TextView view = text(value, size, FG);
        view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        view.setLetterSpacing(-0.018f);
        return view;
    }

    private void start(String name) {
        screen = name;
        generation++;
        if (searchDelay != null) ui.removeCallbacks(searchDelay);
        root = column();
        root.setBackgroundColor(BG);
        root.setFocusableInTouchMode(true);
        setContentView(root);
        root.requestFocus();
    }

    Drawable icon(int resource, int color, int size) {
        Drawable drawable = getDrawable(resource);
        if (drawable == null) return null;
        drawable = drawable.mutate();
        drawable.setTint(color);
        drawable.setBounds(0, 0, dp(size), dp(size));
        return drawable;
    }

    void divider(LinearLayout parent) {
        View line = new View(this);
        line.setBackgroundColor(BORDER);
        parent.addView(line, new LinearLayout.LayoutParams(-1, dp(1)));
    }

    private LinearLayout toolbar(String title, String button, Runnable click) {
        LinearLayout bar = row();
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setMinimumHeight(dp(60));
        bar.setPadding(dp(10), dp(5), dp(16), dp(5));
        if (click != null) {
            TextView back = action("", click);
            back.setCompoundDrawables(icon(R.drawable.nav_back, ACCENT_LIGHT, 22), null, null, null);
            back.setGravity(Gravity.CENTER);
            back.setContentDescription(button == null ? "返回" : button);
            bar.addView(back, new LinearLayout.LayoutParams(dp(48), dp(48)));
        }
        TextView name = heading(title, 24);
        name.setMaxLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        if (click == null) name.setPadding(dp(6), 0, 0, 0);
        bar.addView(name, new LinearLayout.LayoutParams(0, -2, 1));
        return bar;
    }

    private LinearLayout libraryHeader(boolean continuing) {
        LinearLayout bar = row();
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(18), dp(12), dp(16), dp(10));
        ImageView logo = new ImageView(this);
        logo.setImageResource(R.drawable.nebula);
        logo.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        bar.addView(logo, new LinearLayout.LayoutParams(dp(38), dp(38)));
        LinearLayout identity = column();
        identity.setPadding(dp(12), 0, 0, 0);
        identity.addView(heading(continuing ? "继续观看" : client == phoneLibrary ? "星云影库" : "电脑影库", 25));
        TextView connection = text(client == phoneLibrary ? "本机影库" : "局域网影库", 12, MUTED);
        identity.addView(connection);
        bar.addView(identity, new LinearLayout.LayoutParams(0, -2, 1));
        return bar;
    }

    private LinearLayout scrollBody(ScrollView scroll, LinearLayout parent) {
        parent.addView(scroll, new LinearLayout.LayoutParams(-1, 0, 1));
        LinearLayout content = column();
        content.setPadding(dp(18), dp(10), dp(18), dp(24));
        scroll.setFillViewport(true);
        scroll.setClipToPadding(false);
        scroll.addView(content);
        return content;
    }

    private LinearLayout rail(LinearLayout parent) {
        HorizontalScrollView scroll = new HorizontalScrollView(this);
        scroll.setHorizontalScrollBarEnabled(false);
        LinearLayout tabs = row();
        tabs.setPadding(0, dp(3), 0, dp(3));
        scroll.addView(tabs);
        parent.addView(scroll);
        return tabs;
    }

    private void addChip(LinearLayout row, String name, boolean active, Runnable click) {
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-2, -2);
        size.setMarginEnd(dp(7));
        TextView button = chip(name, active, click);
        row.addView(button, size);
        if (active && row.getParent() instanceof HorizontalScrollView) {
            HorizontalScrollView scroll = (HorizontalScrollView) row.getParent();
            scroll.post(() -> scroll.scrollTo(Math.max(0, button.getLeft() - dp(12)), 0));
        }
    }

    EditText input(String hint, String value) {
        EditText field = new EditText(this);
        field.setSingleLine();
        field.setHint(hint);
        field.setText(value);
        field.setTextColor(FG);
        field.setHintTextColor(MUTED);
        field.setTextSize(15);
        field.setPadding(dp(12), dp(10), dp(12), dp(10));
        field.setBackground(outlined(PANEL, 14));
        field.setMinHeight(dp(48));
        return field;
    }

    @Override protected void onActivityResult(int requestCode,int resultCode,Intent data) {
        super.onActivityResult(requestCode,resultCode,data);
        if(requestCode==SourcePages.PHONE_FOLDER&&resultCode==RESULT_OK)sources.phoneFolder(data);
    }

    LinearLayout sourceScreen(String name,String title,Runnable back) {
        start(name);
        root.addView(toolbar(title, "返回", name.equals("sources") || name.equals("online") ? null : back));
        LinearLayout body = scrollBody(new ScrollView(this), root);
        if (name.equals("sources") || name.equals("online")) addNavigation();
        return body;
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
        LinearLayout pairing = group(body);
        ImageView mark = new ImageView(this);
        mark.setImageResource(R.drawable.nav_phone);
        mark.setColorFilter(ACCENT);
        mark.setBackground(shape(ACCENT_FILL, 18));
        mark.setPadding(dp(16), dp(16), dp(16), dp(16));
        LinearLayout.LayoutParams markSize = new LinearLayout.LayoutParams(dp(64), dp(64));
        markSize.gravity = Gravity.CENTER_HORIZONTAL;
        pairing.addView(mark, markSize);
        TextView title = heading("连接电脑影库", 24);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, dp(16), 0, dp(8));
        pairing.addView(title);
        TextView help = text("电脑和手机连接同一局域网。在桌面版的「设置 → 手机同步」开启同步，再粘贴配对码。", 15, MUTED);
        help.setLineSpacing(dp(3), 1f);
        pairing.addView(help);
        EditText entry = input("粘贴配对码", code);
        entry.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        LinearLayout.LayoutParams fieldSize = new LinearLayout.LayoutParams(-1, -2);
        fieldSize.topMargin = dp(18);
        pairing.addView(entry, fieldSize);
        pairing.addView(chip("连接电脑", true, () -> {
            String value = entry.getText().toString().trim();
            if (value.isEmpty()) { entry.setError("请输入配对码"); return; }
            InputMethodManager keyboard = getSystemService(InputMethodManager.class);
            if (keyboard != null) keyboard.hideSoftInputFromWindow(entry.getWindowToken(), 0);
            try { connect(new SyncClient(value), value); }
            catch (Exception error) { status.setText(error.getMessage()); }
        }));
        status = text("", 14, ACCENT);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        pairing.addView(status);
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

    private void navigateCatalog(String value) {
        if (screen.equals("catalog") && section.equals(value)) return;
        section = value;
        search = "";
        genre = "";
        catalogPage(0);
    }

    private void addNavItem(LinearLayout bar, String title, int resource, boolean active, Runnable click) {
        TextView button = action(title, click);
        button.setTextSize(12);
        button.setPadding(dp(5), dp(8), dp(5), dp(8));
        button.setMinimumHeight(dp(64));
        button.setSelected(active);
        button.setTextColor(active ? ACCENT_LIGHT : MUTED);
        button.setCompoundDrawables(null, icon(resource, active ? ACCENT : MUTED, 22), null, null);
        button.setCompoundDrawablePadding(dp(5));
        if (active) button.setBackground(new RippleDrawable(ColorStateList.valueOf(RIPPLE), shape(ACCENT_FILL, 24), null));
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, -2, 1);
        params.setMarginStart(dp(3));
        params.setMarginEnd(dp(3));
        bar.addView(button, params);
    }

    private void addNavigation() {
        divider(root);
        LinearLayout bar = row();
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(PANEL);
        bar.setPadding(dp(6), dp(6), dp(6), dp(6));
        boolean onCatalog = screen.equals("catalog");
        addNavItem(bar, "影库", R.drawable.nav_library, onCatalog && !section.equals("continue"), () -> navigateCatalog(""));
        if (client == phoneLibrary) {
            addNavItem(bar, "在线片源", R.drawable.nav_search, screen.equals("online"), () -> {
                if (!screen.equals("online")) sources.online(search);
            });
        }
        addNavItem(bar, "续播", R.drawable.nav_history, onCatalog && section.equals("continue"), () -> navigateCatalog("continue"));
        if (client == phoneLibrary) {
            addNavItem(bar, "管理", R.drawable.nav_sources, screen.equals("sources"), () -> {
                if (!screen.equals("sources")) sources.home();
            });
        } else addNavItem(bar, "手机影库", R.drawable.nav_phone, false, this::openPhoneLibrary);
        root.addView(bar, new LinearLayout.LayoutParams(-1, -2));
    }

    private void pickGenre() {
        String[] labels = new String[genres.length() + 1];
        labels[0] = "全部题材";
        int selected = 0;
        for (int i = 0; i < genres.length(); i++) {
            labels[i + 1] = genres.optString(i);
            if (genre.equals(labels[i + 1])) selected = i + 1;
        }
        new AlertDialog.Builder(this).setTitle("影片题材")
                .setSingleChoiceItems(labels, selected, (dialog, choice) -> {
                    genre = choice == 0 ? "" : labels[choice];
                    dialog.dismiss();
                    catalogPage(0);
                }).setNegativeButton("取消", null).show();
    }

    private LinearLayout categoryTabs() {
        LinearLayout tabs = row();
        tabs.setGravity(Gravity.CENTER_VERTICAL);
        tabs.setBackground(shape(PANEL, 14));
        tabs.setPadding(dp(3), dp(3), dp(3), dp(3));
        String[][] groups = {{"", "全部"}, {"movie", "电影"}, {"tv", "电视剧"}, {"anime", "动漫"}};
        for (String[] item : groups) {
            boolean selected = section.equals(item[0]);
            TextView button = action(item[1], () -> navigateCatalog(item[0]));
            button.setSelected(selected);
            button.setTextColor(selected ? ACCENT_INK : MUTED);
            if (selected) button.setBackground(new RippleDrawable(ColorStateList.valueOf(0x3024190b), shape(ACCENT, 11), null));
            tabs.addView(button, new LinearLayout.LayoutParams(0, -2, 1));
        }
        return tabs;
    }

    private void catalogPage(int restore) {
        start("catalog");
        boolean continuing = section.equals("continue");
        root.addView(libraryHeader(continuing));
        if (!continuing) {
            EditText box = input("在影库中搜索", search);
            box.setBackground(outlined(PANEL, 24));
            box.setImeOptions(android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH);
            Drawable searchIcon = getDrawable(R.drawable.nav_search);
            if (searchIcon != null) {
                searchIcon.setTint(MUTED);
                searchIcon.setBounds(0, 0, dp(20), dp(20));
                box.setCompoundDrawablesRelative(searchIcon, null, null, null);
                box.setCompoundDrawablePadding(dp(9));
            }
            LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-1, -2);
            size.setMargins(dp(16), dp(0), dp(16), dp(6));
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
            box.setOnEditorActionListener((v, action, event) -> {
                if (action != android.view.inputmethod.EditorInfo.IME_ACTION_SEARCH) return false;
                if (searchDelay != null) ui.removeCallbacks(searchDelay);
                InputMethodManager keyboard = getSystemService(InputMethodManager.class);
                if (keyboard != null) keyboard.hideSoftInputFromWindow(box.getWindowToken(), 0);
                loadCards(false, 0);
                return true;
            });
        }
        catalogScroll = new ScrollView(this);
        LinearLayout body = scrollBody(catalogScroll, root);
        if (!continuing) {
            body.addView(categoryTabs(), new LinearLayout.LayoutParams(-1, -2));
        }
        spotlight = column();
        spotlight.setVisibility(View.GONE);
        body.addView(spotlight);
        LinearLayout listing = row();
        listing.setGravity(Gravity.CENTER_VERTICAL);
        listing.setPadding(0, dp(14), 0, dp(7));
        status = heading(continuing ? "观看记录" : "全部作品", 18);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        listing.addView(status, new LinearLayout.LayoutParams(0, -2, 1));
        if (!continuing) {
            TextView filter = action(genre.isEmpty() ? "题材筛选" : genre, this::pickGenre);
            filter.setCompoundDrawablesRelative(null, null, icon(R.drawable.nav_filter, ACCENT_LIGHT, 18), null);
            filter.setCompoundDrawablePadding(dp(6));
            listing.addView(filter);
        }
        body.addView(listing);
        grid = column();
        body.addView(grid);
        more = chip("加载更多", false, () -> loadCards(true, 0));
        more.setVisibility(View.GONE);
        body.addView(more);
        addNavigation();
        cards.clear();
        loadCards(false, restore);
    }

    private void loadCards(boolean append, int restore) {
        if (!screen.equals("catalog") || (append && loading)) return;
        int current = ++request;
        loading = true;
        if (!append) offset = 0;
        if (cards.isEmpty()) drawSkeletons();
        status.setText("正在读取影库…");
        more.setEnabled(false);
        if (append) more.setText("正在加载…");
        String route = section.equals("continue") ? "/v1/continue" : "/v1/catalog?section=" + SyncClient.query(section)
                + "&genre=" + SyncClient.query(genre) + "&search=" + SyncClient.query(search) + "&offset=" + offset;
        LibraryClient connected = client;
        async(generation, () -> connected.get(route), data -> {
            if (current != request) return;
            loading = false;
            if (!append) cards.clear();
            JSONArray entries = data.optJSONArray("items");
            if (entries != null) for (int i = 0; i < entries.length(); i++) {
                JSONObject item = entries.optJSONObject(i);
                if (item != null) cards.add(item);
                offset++;
            }
            int total = data.optInt("total", cards.size());
            boolean emptyHome = total == 0 && connected == phoneLibrary && section.isEmpty() && search.isEmpty() && genre.isEmpty();
            status.setText(emptyHome ? "影库暂时为空"
                    : total == 0 ? (section.equals("continue") ? "还没有续播记录" : "没有找到作品") : count(total) + " 部作品");
            int scroll = append ? catalogScroll.getScrollY() : restore;
            drawCards();
            more.setEnabled(true);
            more.setText(emptyHome ? "选择存储源" : "加载更多");
            more.setOnClickListener(v -> { if (emptyHome) sources.home(); else loadCards(true, 0); });
            more.setVisibility(emptyHome || offset < total ? View.VISIBLE : View.GONE);
            if (!append || scroll > 0) catalogScroll.post(() -> { if (current == request) catalogScroll.scrollTo(0, scroll); });
        }, error -> {
            if (current != request) return;
            loading = false;
            if (cards.isEmpty()) { grid.removeAllViews(); spotlight.setVisibility(View.GONE); }
            status.setText(error);
            more.setEnabled(true);
            more.setText("重试");
            more.setOnClickListener(v -> loadCards(append, restore));
            more.setVisibility(View.VISIBLE);
        });
    }

    private int cardColumns() {
        int width = getResources().getConfiguration().screenWidthDp;
        float scale = getResources().getConfiguration().fontScale;
        if (section.equals("continue")) return width >= 720 && scale < 1.3f ? 2 : 1;
        if (scale >= 1.5f && width < 480) return 1;
        return width >= 900 ? 4 : width >= 600 ? 3 : 2;
    }

    private int artworkHeight(int columns) {
        int width = getResources().getConfiguration().screenWidthDp;
        return Math.max(120, Math.min(360, (width - 36 - (columns - 1) * 12) / columns * 3 / 2));
    }

    private LinearLayout addCardRow(LinearLayout parent) {
        LinearLayout line = row();
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.bottomMargin = dp(14);
        parent.addView(line, params);
        return line;
    }

    private LinearLayout.LayoutParams cardSize(int index, int columns) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, -2, 1);
        if (index + 1 < columns) params.setMarginEnd(dp(12));
        return params;
    }

    private void drawSkeletons() {
        grid.removeAllViews();
        spotlight.setVisibility(View.GONE);
        int columns = cardColumns();
        int height = section.equals("continue") ? 102 : artworkHeight(columns) + 58;
        for (int i = 0; i < 2; i++) {
            LinearLayout line = addCardRow(grid);
            for (int j = 0; j < columns; j++) {
                View placeholder = new View(this);
                placeholder.setBackground(shape(PANEL, 12));
                placeholder.setMinimumHeight(dp(height));
                placeholder.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
                line.addView(placeholder, cardSize(j, columns));
            }
        }
    }

    private void drawCards() {
        grid.removeAllViews();
        drawSpotlight();
        int columns = cardColumns();
        for (int i = 0; i < cards.size(); i += columns) {
            LinearLayout line = addCardRow(grid);
            for (int j = 0; j < columns; j++) {
                LinearLayout.LayoutParams size = cardSize(j, columns);
                if (i + j >= cards.size()) { line.addView(new View(this), size); continue; }
                JSONObject item = cards.get(i + j);
                line.addView(card(item, artworkHeight(columns)), size);
            }
        }
    }

    private void drawSpotlight() {
        if (spotlight == null) return;
        spotlight.removeAllViews();
        boolean featuredPage = section.isEmpty() && genre.isEmpty() && search.isEmpty();
        if (!featuredPage || cards.isEmpty()) { spotlight.setVisibility(View.GONE); return; }
        JSONObject featured = cards.get(0);
        for (JSONObject item : cards) {
            if (!item.isNull("poster") && !item.optString("poster").isEmpty()) { featured = item; break; }
        }
        JSONObject selected = featured;
        boolean vertical = getResources().getConfiguration().fontScale >= 1.5f;
        LinearLayout feature = column();
        feature.setOrientation(vertical ? LinearLayout.VERTICAL : LinearLayout.HORIZONTAL);
        feature.setGravity(Gravity.CENTER_VERTICAL);
        feature.setBackground(outlined(PANEL, 18));
        feature.setPadding(dp(16), dp(17), dp(16), dp(17));
        LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(-1, -2);
        size.topMargin = dp(14);
        spotlight.addView(feature, size);
        LinearLayout words = column();
        words.setPadding(0, 0, dp(13), 0);
        TextView label = text("影库精选", 12, ACCENT_LIGHT);
        words.addView(label);
        TextView name = heading(title(selected), 23);
        name.setMaxLines(3);
        name.setEllipsize(TextUtils.TruncateAt.END);
        name.setPadding(0, dp(6), 0, dp(6));
        words.addView(name);
        TextView facts = text(type(selected) + year(selected), 13, MUTED);
        words.addView(facts);
        TextView play = chip(selected.isNull("seriesKey") ? "观看影片" : "查看剧集", true, () -> {
            restoreScroll = catalogScroll.getScrollY();
            detailPage(selected);
        });
        LinearLayout.LayoutParams playSize = new LinearLayout.LayoutParams(-2, -2);
        playSize.topMargin = dp(15);
        words.addView(play, playSize);
        feature.addView(words, vertical ? new LinearLayout.LayoutParams(-1, -2) : new LinearLayout.LayoutParams(0, -2, 1));
        int posterWidth = getResources().getConfiguration().screenWidthDp >= 600 ? 146 : 108;
        LinearLayout.LayoutParams cover = new LinearLayout.LayoutParams(dp(posterWidth), dp(posterWidth * 1.5f));
        if (vertical) { cover.gravity = Gravity.CENTER_HORIZONTAL; cover.topMargin = dp(14); }
        feature.addView(artwork(selected), cover);
        spotlight.setVisibility(View.VISIBLE);
    }

    private String sourceLabel(JSONObject item) {
        if (item.has("onlineUrl")) return "在线";
        if (item.has("drive")) return "云盘";
        if (item.has("uri")) return "本地";
        return "";
    }

    private FrameLayout artwork(JSONObject item) {
        FrameLayout frame = new FrameLayout(this);
        frame.setBackground(outlined(PANEL, 14));
        frame.setClipToOutline(true);
        frame.addView(poster(item), new FrameLayout.LayoutParams(-1, -1));
        String origin = sourceLabel(item);
        if (!origin.isEmpty()) {
            TextView badge = text(origin, 11, FG);
            badge.setPadding(dp(7), dp(3), dp(7), dp(3));
            badge.setBackground(shape(0xe60e0d0c, 6));
            FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(-2, -2, Gravity.TOP | Gravity.START);
            params.setMargins(dp(7), dp(7), dp(7), 0);
            frame.addView(badge, params);
        }
        return frame;
    }

    private LinearLayout card(JSONObject item, int height) {
        boolean recent = item.has("position");
        LinearLayout card = recent ? row() : column();
        card.setGravity(recent ? Gravity.CENTER_VERTICAL : Gravity.TOP);
        card.setBackground(recent ? outlined(PANEL, 14) : shape(BG, 14));
        if (recent) {
            card.setPadding(dp(8), dp(8), dp(8), dp(8));
            card.addView(artwork(item), new LinearLayout.LayoutParams(dp(126), dp(88)));
        } else {
            card.addView(artwork(item), new LinearLayout.LayoutParams(-1, dp(height)));
        }
        LinearLayout line = column();
        line.setPadding(recent ? dp(12) : dp(1), dp(9), dp(3), dp(10));
        TextView name = heading(title(item), 15);
        name.setMaxLines(2);
        if (!recent) name.setMinLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        line.addView(name);
        String meta = recent ? "看到 " + PhonePlayer.clock(Math.round(item.optDouble("position", 0) * 1000))
                : item.has("episodeCount") ? count(item.optInt("seasonCount")) + " 季 · " + count(item.optInt("episodeCount")) + " 集" : type(item) + year(item);
        TextView label = text(meta, 12, MUTED);
        label.setMaxLines(2);
        label.setFontFeatureSettings("tnum");
        line.addView(label);
        if (recent && item.optDouble("duration", 0) > 0) {
            ProgressBar progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
            progress.setMax(1000);
            progress.setProgress((int) Math.max(0, Math.min(1000, item.optDouble("position", 0) / item.optDouble("duration") * 1000)));
            progress.setProgressTintList(ColorStateList.valueOf(ACCENT));
            progress.setProgressBackgroundTintList(ColorStateList.valueOf(BORDER));
            progress.setContentDescription("观看进度");
            LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, dp(4));
            params.topMargin = dp(8);
            line.addView(progress, params);
        }
        card.addView(line, recent ? new LinearLayout.LayoutParams(0, -2, 1) : new LinearLayout.LayoutParams(-1, -2));
        card.setClipToOutline(true);
        card.setForeground(new RippleDrawable(ColorStateList.valueOf(RIPPLE), null, shape(Color.WHITE, 14)));
        card.setFocusable(true);
        String origin = sourceLabel(item);
        card.setContentDescription(title(item) + "，" + meta + (origin.isEmpty() ? "" : "，" + origin));
        card.setOnClickListener(v -> { restoreScroll = catalogScroll.getScrollY(); detailPage(item); });
        return card;
    }

    private ImageView poster(JSONObject data) {
        ImageView image = new ImageView(this);
        image.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        image.setImageResource(R.drawable.nebula);
        image.setBackgroundColor(RAISED);
        image.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        String id = data.optString("artworkId", "");
        String url = data.isNull("poster") ? "" : data.optString("poster", "");
        String key = id + "|" + url;
        Bitmap hit = covers.get(key);
        if (hit != null) { image.setScaleType(ImageView.ScaleType.CENTER_CROP); image.setImageBitmap(hit); }
        else if (!id.isEmpty() || !url.isEmpty()) {
            LibraryClient connected = client;
            imageWork.execute(() -> {
                Bitmap bitmap = connected.artwork(id, url);
                if (bitmap != null && connected == client) {
                    covers.put(key, bitmap);
                    ui.post(() -> { if (connected == client) { image.setScaleType(ImageView.ScaleType.CENTER_CROP); image.setImageBitmap(bitmap); } });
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
            else {
                loading.setText("暂无可用分集资料");
                body.addView(chip("重试", false, () -> detailPage(item)));
            }
        }, error -> {
            loading.setText(error);
            body.addView(chip("重试", false, () -> detailPage(item)));
        });
    }

    private void drawDetails(LinearLayout body, JSONObject summary) {
        body.removeAllViews();
        FrameLayout coverStage = new FrameLayout(this);
        coverStage.setBackground(outlined(PANEL, 18));
        int posterWidth = Math.min(170, Math.max(120, getResources().getConfiguration().screenWidthDp / 3));
        FrameLayout.LayoutParams posterSize = new FrameLayout.LayoutParams(dp(posterWidth), dp(posterWidth * 1.5f), Gravity.CENTER);
        coverStage.addView(artwork(summary), posterSize);
        body.addView(coverStage, new LinearLayout.LayoutParams(-1, dp(posterWidth * 1.5f + 34)));

        TextView name = heading(title(summary), 28);
        name.setPadding(0, dp(20), 0, dp(6));
        body.addView(name);
        String meta = type(summary) + year(summary);
        if (summary.has("episodeCount")) meta += " · " + count(summary.optInt("seasonCount")) + " 季 · " + count(summary.optInt("episodeCount")) + " 集";
        if (!summary.isNull("rating")) {
            NumberFormat rating = NumberFormat.getNumberInstance();
            rating.setMaximumFractionDigits(1);
            rating.setMinimumFractionDigits(1);
            meta += " · ★ " + rating.format(summary.optDouble("rating"));
        }
        TextView facts = text(meta, 14, MUTED);
        body.addView(facts);
        JSONArray tags = summary.optJSONArray("genres");
        if (tags != null && tags.length() > 0) {
            List<String> labels = new ArrayList<>();
            for (int i = 0; i < Math.min(tags.length(), 4); i++) labels.add(tags.optString(i));
            TextView genreLine = text(TextUtils.join("  ·  ", labels), 13, ACCENT_LIGHT);
            genreLine.setPadding(0, dp(8), 0, 0);
            body.addView(genreLine);
        }
        LinearLayout actions = column();
        actions.setPadding(0, dp(20), 0, dp(18));
        body.addView(actions);
        divider(body);
        if (!summary.isNull("overview") && !summary.optString("overview").isEmpty()) {
            TextView intro = heading("剧情简介", 18);
            intro.setPadding(0, dp(20), 0, dp(7));
            body.addView(intro);
            String overview = summary.optString("overview");
            TextView description = text(overview, 15, FG);
            description.setLineSpacing(dp(3), 1f);
            description.setMaxLines(5);
            description.setEllipsize(TextUtils.TruncateAt.END);
            body.addView(description);
            TextView expand = action("展开简介", () -> {});
            expand.setVisibility(View.GONE);
            expand.setOnClickListener(v -> {
                boolean collapsed = description.getMaxLines() == 5;
                description.setMaxLines(collapsed ? Integer.MAX_VALUE : 5);
                expand.setText(collapsed ? "收起简介" : "展开简介");
            });
            body.addView(expand, new LinearLayout.LayoutParams(-2, -2));
            description.post(() -> {
                android.text.Layout layout = description.getLayout();
                if (layout != null && layout.getLineCount() > 0 &&
                        layout.getEllipsisCount(layout.getLineCount() - 1) > 0) expand.setVisibility(View.VISIBLE);
            });
        }
        LinearLayout picker = column();
        body.addView(picker);
        detailActions(summary, actions, picker);
    }

    private void detailActions(JSONObject summary, LinearLayout actions, LinearLayout picker) {
        actions.removeAllViews();
        List<JSONObject> episodes = seasons.get(season);
        JSONObject resumeEpisode = resume != null && (resume.isNull("season") || resume.optInt("season", 1) == season) ? resume : null;
        JSONObject item = resumeEpisode != null ? resumeEpisode : (episodes != null && !episodes.isEmpty() ? episodes.get(0) : summary);
        if (!item.optString("id").isEmpty()) {
            long start = resumeEpisode == null ? -1 : Math.round(resumeEpisode.optDouble("position", 0) * 1000);
            String label = resumeEpisode != null ? "续播" + episodeSuffix(item) + " · " + PhonePlayer.clock(start)
                    : "播放" + (item.isNull("episode") ? "" : " · " + episodeLabel(item));
            TextView watch = chip(label, true, () -> play(item));
            watch.setMinimumHeight(dp(54));
            watch.setCompoundDrawablesRelative(icon(R.drawable.control_play, ACCENT_INK, 20), null, null, null);
            watch.setCompoundDrawablePadding(dp(8));
            actions.addView(watch, new LinearLayout.LayoutParams(-1, -2));
        }
        drawEpisodes(picker, () -> detailActions(summary, actions, picker));
    }

    private void drawEpisodes(LinearLayout target, Runnable redraw) {
        target.removeAllViews();
        if (seasons.isEmpty()) return;
        LinearLayout header = row();
        header.setGravity(Gravity.CENTER_VERTICAL);
        header.setPadding(0, dp(12), 0, dp(5));
        header.addView(heading("选集", 20), new LinearLayout.LayoutParams(0, -2, 1));
        TextView sort = action(episodeDescending ? "倒序" : "正序", () -> {
            episodeDescending = !episodeDescending;
            redraw.run();
        });
        sort.setContentDescription(episodeDescending ? "按集数倒序排列，点击切换正序" : "按集数正序排列，点击切换倒序");
        header.addView(sort);
        target.addView(header);
        LinearLayout tabs = rail(target);
        for (Map.Entry<Integer, List<JSONObject>> entry : seasons.entrySet()) {
            int number = entry.getKey();
            addChip(tabs, (number == 0 ? "特别篇" : "第 " + number + " 季") + " · " + entry.getValue().size() + " 集",
                    season == number, () -> { season = number; redraw.run(); });
        }
        List<JSONObject> currentSeason = seasons.get(season);
        if (currentSeason == null) return;
        List<JSONObject> episodes = new ArrayList<>(currentSeason);
        episodes.sort((first, second) -> {
            if (first.isNull("episode") || second.isNull("episode")) return Boolean.compare(first.isNull("episode"), second.isNull("episode"));
            int comparison = Integer.compare(first.optInt("episode"), second.optInt("episode"));
            return episodeDescending ? -comparison : comparison;
        });
        int columns = getResources().getConfiguration().fontScale >= 1.5f ? 2 : getResources().getConfiguration().screenWidthDp >= 600 ? 5 : 3;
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
        boolean wide = getResources().getConfiguration().screenWidthDp >= 600 && getResources().getConfiguration().fontScale < 1.3f;
        int controls = wide ? 136 : 187;
        watch.view.setLayoutParams(full || episodeScroll == null ? new LinearLayout.LayoutParams(-1, 0, 1)
                : new LinearLayout.LayoutParams(-1, Math.min(width * 9 / 16 + dp(controls), height * 2 / 3)));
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

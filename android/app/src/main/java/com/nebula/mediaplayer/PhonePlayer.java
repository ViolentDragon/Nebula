package com.nebula.mediaplayer;

import android.content.res.ColorStateList;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
import android.app.AlertDialog;
import android.view.Surface;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.GestureDetector;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.TextView;
import org.json.JSONObject;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;

final class PhonePlayer {
    final LinearLayout view;
    private final MainActivity activity;
    private final LibraryClient client;
    private final ExecutorService work;
    private final JSONObject item;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private final FrameLayout video;
    private final SurfaceView surface;
    private final TextView status, time, toggle, fullscreen, quality, qualityStatus;
    private final LinearLayout controlsBox, controlArea, transportRow, optionRow;
    private final TextView jumpBack, jumpForward, sourceButton;
    private final StandaloneLibrary onlineLibrary;
    private final Runnable hideControls = () -> { if (this.full && !this.dragging) hideFullscreenControls(); };
    private QualityVideoView renderer;
    private Surface decoderSurface;
    private int qualityMode;
    private java.util.concurrent.ExecutorService sourceWork;
    private Future<?> routeTask;
    private int routeRevision;
    private boolean autoChecked, playAfterPrepare = true;
    private JSONObject rollback;
    private String routeStatus = "";
    private final SeekBar progress;
    private MediaPlayer player;
    private JSONObject target;
    private android.media.MediaDataSource source;
    private boolean surfaceReady, closed, prepared, dragging, ended, full;
    private int videoWidth, videoHeight;
    private long lastSync;
    private final Runnable tick = new Runnable() {
        @Override public void run() {
            if (closed) return;
            update();
            if (prepared && player != null && player.isPlaying() && System.currentTimeMillis() - lastSync >= 8_000) sync(false);
            ui.postDelayed(this, 350);
        }
    };

    PhonePlayer(MainActivity activity, LibraryClient client, ExecutorService work, JSONObject item) {
        this.activity = activity; this.client = client; this.work = work; this.item = item;
        onlineLibrary = client instanceof StandaloneLibrary && item.has("onlineUrl") ? (StandaloneLibrary) client : null;
        view = activity.column();
        view.setBackgroundColor(MainActivity.PLAYER);

        video = new FrameLayout(activity);
        video.setBackgroundColor(Color.BLACK);
        LinearLayout.LayoutParams videoSize = new LinearLayout.LayoutParams(-1, 0, 1);
        view.addView(video, videoSize);
        surface = new SurfaceView(activity);
        video.addView(surface, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
        status = activity.text("正在获取播放地址…", 14, MainActivity.FG);
        status.setGravity(Gravity.CENTER);
        status.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        status.setPadding(activity.dp(18), 0, activity.dp(18), 0);
        video.addView(status, new FrameLayout.LayoutParams(-1, -1));
        video.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> fitVideo());
        video.setContentDescription("视频画面。全屏时轻触显示控制栏，双击切换全屏。");
        GestureDetector gestures = new GestureDetector(activity, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onDown(MotionEvent event) { return true; }
            @Override public boolean onSingleTapConfirmed(MotionEvent event) { if (full) showFullscreenControls(); else toggle(); return true; }
            @Override public boolean onDoubleTap(MotionEvent event) { activity.setFullscreen(!full); return true; }
        });
        video.setOnTouchListener((v, event) -> gestures.onTouchEvent(event));
        video.setOnHoverListener((v, event) -> {
            if (full && event.getY() >= video.getHeight() - activity.dp(100)) showFullscreenControls();
            return false;
        });
        surface.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override public void surfaceCreated(SurfaceHolder holder) {
                if (renderer != null) return;
                surfaceReady = true;
                if (player != null) player.setDisplay(holder);
                else prepare();
            }
            @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) { fitVideo(); }
            @Override public void surfaceDestroyed(SurfaceHolder holder) {
                if (renderer != null) return;
                surfaceReady = false;
                if (player != null) player.setDisplay(null);
            }
        });

        controlsBox = activity.column();
        controlsBox.setBackgroundColor(MainActivity.PLAYER);
        controlsBox.setPadding(activity.dp(10),activity.dp(5),activity.dp(10),activity.dp(8));
        view.addView(controlsBox, new LinearLayout.LayoutParams(-1, -2));
        progress = new SeekBar(activity);
        progress.setMax(1000);
        progress.setEnabled(false);
        progress.setContentDescription("播放进度");
        progress.setProgressTintList(ColorStateList.valueOf(MainActivity.ACCENT));
        progress.setThumbTintList(ColorStateList.valueOf(MainActivity.ACCENT_LIGHT));
        progress.setProgressBackgroundTintList(ColorStateList.valueOf(MainActivity.BORDER));
        controlsBox.addView(progress, new LinearLayout.LayoutParams(-1, activity.dp(48)));
        progress.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int value, boolean fromUser) {
                if (fromUser && prepared) time.setText(clock((long) player.getDuration() * value / 1000) + " / " + clock(player.getDuration()));
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { dragging = true; }
            @Override public void onStopTrackingTouch(SeekBar bar) {
                if (prepared) seek((long) player.getDuration() * bar.getProgress() / 1000);
                dragging = false;
                if (full) showFullscreenControls();
            }
        });

        LinearLayout info = activity.row();
        info.setGravity(Gravity.CENTER_VERTICAL);
        info.setPadding(activity.dp(12), 0, activity.dp(12), 0);
        LinearLayout identity = activity.column();
        TextView title = activity.heading(MainActivity.title(item) + MainActivity.episodeSuffix(item), 14);
        title.setSingleLine();
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        identity.addView(title);
        qualityStatus = activity.text("", 12, MainActivity.MUTED);
        qualityStatus.setSingleLine();
        qualityStatus.setEllipsize(android.text.TextUtils.TruncateAt.END);
        identity.addView(qualityStatus);
        info.addView(identity, new LinearLayout.LayoutParams(0, -2, 1));
        time = activity.text("00:00 / 00:00", 12, MainActivity.MUTED);
        time.setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        time.setFontFeatureSettings("tnum");
        time.setSingleLine(true);
        time.setPadding(activity.dp(8), 0, 0, 0);
        int timeWidth = (int) Math.ceil(time.getPaint().measureText("00:00:00 / 00:00:00")) + activity.dp(8);
        info.addView(time, new LinearLayout.LayoutParams(Math.max(activity.dp(116), timeWidth), -2));
        controlsBox.addView(info, new LinearLayout.LayoutParams(-1, -2));

        controlArea = activity.column();
        controlsBox.addView(controlArea, new LinearLayout.LayoutParams(-1, -2));
        transportRow = activity.row();
        transportRow.setGravity(Gravity.CENTER);
        transportRow.setPadding(0, activity.dp(4), 0, activity.dp(4));
        controlArea.addView(transportRow);
        optionRow = activity.row();
        optionRow.setGravity(Gravity.CENTER);
        controlArea.addView(optionRow);
        jumpBack = activity.action("10 秒", () -> jump(-10_000));
        jumpBack.setContentDescription("后退十秒");
        jumpBack.setCompoundDrawablesRelative(activity.icon(R.drawable.control_rewind, MainActivity.ACCENT_LIGHT, 19), null, null, null);
        addControl(transportRow, jumpBack, false);
        toggle = activity.chip("播放", true, this::toggle);
        toggle.setCompoundDrawablesRelative(activity.icon(R.drawable.control_play, MainActivity.ACCENT_INK, 21), null, null, null);
        addControl(transportRow, toggle, true);
        jumpForward = activity.action("10 秒", () -> jump(10_000));
        jumpForward.setContentDescription("快进十秒");
        jumpForward.setCompoundDrawablesRelative(null, null, activity.icon(R.drawable.control_forward, MainActivity.ACCENT_LIGHT, 19), null);
        addControl(transportRow, jumpForward, false);
        sourceButton = onlineLibrary == null ? null : activity.chip("切换片源", false, this::scrapeMenu);
        if (sourceButton != null) addControl(optionRow, sourceButton, false);
        quality = activity.chip("1080p", false, this::pickQuality);
        if (QualityVideoView.supported(activity)) { addControl(optionRow, quality, false); enableRenderer(); }
        fullscreen = activity.chip("全屏", false, () -> activity.setFullscreen(!full));
        fullscreen.setCompoundDrawablesRelative(activity.icon(R.drawable.control_full, MainActivity.ACCENT_LIGHT, 17), null, null, null);
        fullscreen.setContentDescription("进入全屏");
        addControl(optionRow, fullscreen, false);
        layoutForWidth();
        setTransportEnabled(false);
        ui.post(tick);
        open();
    }

    private void addControl(LinearLayout row, TextView control, boolean primary) {
        control.setTextSize(primary ? 15 : 13);
        control.setPadding(activity.dp(6), activity.dp(6), activity.dp(6), activity.dp(6));
        control.setCompoundDrawablePadding(activity.dp(5));
        control.setMinimumHeight(activity.dp(primary ? 54 : 48));
        control.setMaxLines(2);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(0, -2, primary ? 1.15f : 1f);
        params.setMarginStart(activity.dp(3));
        params.setMarginEnd(activity.dp(3));
        row.addView(control, params);
    }

    void layoutForWidth() {
        boolean wide = activity.getResources().getConfiguration().screenWidthDp >= 600
                && activity.getResources().getConfiguration().fontScale < 1.3f;
        controlArea.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        transportRow.setLayoutParams(wide ? new LinearLayout.LayoutParams(0,-2,1) : new LinearLayout.LayoutParams(-1,-2));
        optionRow.setLayoutParams(wide ? new LinearLayout.LayoutParams(0,-2,1) : new LinearLayout.LayoutParams(-1,-2));
    }

    private void setTransportEnabled(boolean enabled) {
        jumpBack.setEnabled(enabled);
        jumpForward.setEnabled(enabled);
        toggle.setEnabled(enabled);
        if (sourceButton != null) sourceButton.setEnabled(enabled);
    }

    private void enableRenderer() {
        surface.setVisibility(View.GONE);
        boolean anime = onlineLibrary != null && "anime".equals(item.optString("section")) && onlineLibrary.anime4kEnhancement();
        renderer = new QualityVideoView(activity, anime, new QualityVideoView.Listener() {
            @Override public void ready(Surface input) {
                if (closed || renderer == null) return;
                decoderSurface = input; surfaceReady = true;
                if (player != null) player.setSurface(input);
                else prepare();
            }
            @Override public void applied(int mode, int width, int height, boolean anime4k) {
                if (mode != qualityMode) return;
                quality.setText(QualityVideoView.OPTIONS[mode]);
                quality.setContentDescription("画质 " + quality.getText() + "，" + width + " × " + height +
                        (anime4k ? "，Anime4K" : ""));
                qualityStatus.setText((anime4k ? "Anime4K · " : "") + width + "×" + height +
                        (routeStatus.isEmpty() ? "" : " · " + routeStatus));
            }
            @Override public void qualityFallback() {
                qualityMode = 0;
                quality.setText(QualityVideoView.OPTIONS[0]);
                qualityStatus.setText("设备已回退到 1080p");
            }
            @Override public void unavailable() {
                if (renderer == null) return;
                QualityVideoView failed = renderer;
                renderer = null;
                surfaceReady = false;
                decoderSurface = null;
                failed.shutdown();
                video.removeView(failed);
                surface.setVisibility(View.VISIBLE);
                quality.setText("画质");
                quality.setEnabled(false);
                quality.setContentDescription("画质调节不可用，使用系统画质");
                qualityStatus.setText("使用系统画质");
                fitVideo();
            }
        });
        video.addView(renderer, 1, new FrameLayout.LayoutParams(-1, -1, Gravity.CENTER));
    }

    private void pickQuality() {
        if (renderer == null) return;
        new AlertDialog.Builder(activity).setTitle("播放画质")
                .setSingleChoiceItems(QualityVideoView.OPTIONS, qualityMode, (dialog, selected) -> {
                    qualityMode = selected;
                    quality.setText(QualityVideoView.OPTIONS[selected]);
                    if (renderer != null) renderer.quality(selected);
                    dialog.dismiss();
                    if (full) showFullscreenControls();
                }).setNegativeButton("关闭", null).show();
    }

    private void open(){open(false);}

    private void open(boolean preview) {
        work.execute(() -> {
            try {
                JSONObject response = client.get("/v1/play?id=" + SyncClient.query(item.getString("id"))+(preview?"&preview=1":""));
                android.media.MediaDataSource ranges = null;
                if (response.has("stream")) {
                    ranges = client.mediaSource(response.getString("stream"));
                    try { ranges.getSize(); }
                    catch (Exception error) { closeSource(ranges); throw error; }
                }
                final android.media.MediaDataSource media = ranges;
                ui.post(() -> {
                    if (closed) { closeSource(media); return; }
                    target = response;
                    source = media;
                    prepare();
                });
            } catch (Exception error) {
                ui.post(() -> { if (!closed) showError(error.getMessage()); });
            }
        });
    }

    private void prepare() {
        if (closed || player != null || target == null || !surfaceReady) return;
        try {
            MediaPlayer next = new MediaPlayer();
            player = next;
            next.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_MOVIE).build());
            if (renderer != null) next.setSurface(decoderSurface);
            else next.setDisplay(surface.getHolder());
            next.setScreenOnWhilePlaying(true);
            if (source != null) {
                next.setDataSource(source);
            } else {
                String url = target.getString("url");
                if (!url.startsWith("https://") && !url.startsWith("content://")) throw new java.io.IOException("播放地址无效");
                Map<String, String> headers = new HashMap<>();
                JSONObject data = target.optJSONObject("headers");
                if (data != null) for (Iterator<String> keys = data.keys(); keys.hasNext();) {
                    String key = keys.next();
                    headers.put(key, data.getString(key));
                }
                next.setDataSource(activity, Uri.parse(url), headers);
            }
            next.setOnVideoSizeChangedListener((mp, w, h) -> {
                if (closed || player != mp) return;
                videoWidth = w; videoHeight = h;
                if (renderer != null) renderer.videoSize(w, h);
                fitVideo();
                considerUpgrade();
            });
            next.setOnPreparedListener(mp -> {
                if (closed || player != mp) return;
                long resume = Math.round(target.optDouble("position", 0) * 1000);
                if (rollback != null && resume >= mp.getDuration()) {
                    handlePlaybackError("备用线路无法从当前进度播放");
                    return;
                }
                if (rollback != null) {
                    rollback = null;
                    setRouteStatus(target.optString("vodRoute"));
                }
                prepared = true;
                lastSync = System.currentTimeMillis();
                progress.setEnabled(true);
                setTransportEnabled(true);
                status.setVisibility(View.GONE);
                if (resume > 0 && resume < mp.getDuration()) seek(resume);
                if (activity.isVisible() && playAfterPrepare) mp.start();
                update();
                considerUpgrade();
            });
            next.setOnCompletionListener(mp -> {
                if (closed || player != mp) return;
                ended = true;
                sync(true);
                update();
            });
            next.setOnErrorListener((mp, what, extra) -> {
                if(closed||player!=mp)return true;
                handlePlaybackError("此视频暂时无法播放，可返回影库重试。");
                return true;
            });
            status.setText("正在加载视频…");
            next.prepareAsync();
        } catch (Exception error) {
            handlePlaybackError("此视频暂时无法播放，可返回影库重试。");
        }
    }

    private void handlePlaybackError(String message){
        if (rollback != null) {
            target = rollback;
            rollback = null;
            release();
            setRouteStatus("备用线路不可用，已恢复原片源");
            prepare();
            return;
        }
        boolean fallback=target!=null&&target.optBoolean("previewAvailable")&&!prepared;
        release();
        prepared=false;
        progress.setEnabled(false);
        if(fallback){
            target=null;
            showError("正在尝试阿里云盘转码画质…");
            open(true);
        }else showError(message);
    }

    private void showError(String message) {
        status.setText(message == null ? "暂时无法播放" : message);
        status.setVisibility(View.VISIBLE);
        if (full) showFullscreenControls();
    }

    private void fitVideo() {
        if (videoWidth <= 0 || videoHeight <= 0 || video.getWidth() == 0 || video.getHeight() == 0) return;
        final float scale = Math.min((float) video.getWidth() / videoWidth, (float) video.getHeight() / videoHeight);
        final int width = Math.round(videoWidth * scale);
        final int height = Math.round(videoHeight * scale);
        View display = renderer == null ? surface : renderer;
        FrameLayout.LayoutParams size = (FrameLayout.LayoutParams) display.getLayoutParams();
        if (size.width == width && size.height == height) return;
        size.width = width;
        size.height = height;
        display.setLayoutParams(size);
    }

    private void toggle() {
        if (!prepared || player == null) return;
        if (player.isPlaying()) pause();
        else {
            if (ended) { seek(0); ended = false; }
            player.start();
            update();
        }
    }

    void pause() {
        if (!prepared || player == null) return;
        if (player.isPlaying()) player.pause();
        sync(ended);
        update();
    }

    private void jump(long delta) {
        if (prepared && player != null) seek(Math.max(0, Math.min(player.getDuration(), player.getCurrentPosition() + delta)));
    }

    private void seek(long ms) {
        if (Build.VERSION.SDK_INT >= 26) player.seekTo(ms, MediaPlayer.SEEK_CLOSEST);
        else player.seekTo((int) ms);
    }

    private void update() {
        if (player == null || !prepared) return;
        if (!dragging) {
            int duration = player.getDuration();
            int position = ended ? duration : player.getCurrentPosition();
            time.setText(clock(position) + " / " + clock(duration));
            if (duration > 0) progress.setProgress((int) ((long) position * 1000 / duration));
        }
        boolean playing = player.isPlaying();
        video.setKeepScreenOn(playing);
        String label = playing ? "暂停" : "播放";
        if (!label.contentEquals(toggle.getText())) {
            toggle.setText(label);
            toggle.setCompoundDrawablesRelative(activity.icon(playing ? R.drawable.control_pause : R.drawable.control_play, MainActivity.ACCENT_INK, 21), null, null, null);
        }
    }

    private void sync(boolean finished) {
        if (!prepared || player == null || player.getDuration() <= 0) return;
        int duration = player.getDuration();
        int position = finished ? duration : player.getCurrentPosition();
        String id = item.optString("id");
        if (id.isEmpty()) return;
        lastSync = System.currentTimeMillis();
        work.execute(() -> {
            try {
                client.post("/v1/progress", new JSONObject().put("id", id).put("position", position / 1000.0)
                        .put("duration", duration / 1000.0).put("finished", finished));
            } catch (Exception ignored) { /* The next playback update retries the active session. */ }
        });
    }

    void setFullscreen(boolean fullscreenMode) {
        if (full == fullscreenMode) return;
        full = fullscreenMode;
        fullscreen.setText(fullscreenMode ? "退出" : "全屏");
        fullscreen.setCompoundDrawablesRelative(activity.icon(fullscreenMode ? R.drawable.control_exit : R.drawable.control_full, MainActivity.ACCENT_LIGHT, 17), null, null, null);
        fullscreen.setContentDescription(fullscreenMode ? "退出全屏" : "进入全屏");
        ui.removeCallbacks(hideControls);
        if (full) {
            view.removeView(controlsBox);
            video.addView(controlsBox, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
            hideFullscreenControls();
        } else {
            video.removeView(controlsBox);
            view.addView(controlsBox, new LinearLayout.LayoutParams(-1, -2));
            controlsBox.setVisibility(View.VISIBLE);
        }
    }

    private void hideFullscreenControls() { controlsBox.setVisibility(View.GONE); }

    private void showFullscreenControls() {
        controlsBox.setVisibility(View.VISIBLE);
        ui.removeCallbacks(hideControls);
        if (full) ui.postDelayed(hideControls, 3200);
    }

    private void considerUpgrade() {
        if (onlineLibrary == null || !onlineLibrary.autoHdScrape() || autoChecked || !prepared ||
                videoWidth <= 0 || videoHeight <= 0 || OnlinePlayback.fullHd(videoWidth, videoHeight)) return;
        autoChecked = true;
        requestRoutes(true);
    }

    private void setRouteStatus(String value) {
        routeStatus = value;
        qualityStatus.setText(value);
    }

    private void scrapeMenu() {
        if (!prepared) return;
        if (routeTask != null) {
            cancelRoutes();
            setRouteStatus("已取消刮削");
            return;
        }
        new AlertDialog.Builder(activity).setTitle("片源与刮削")
                .setItems(new String[]{"刮削高清源", "切换片源"}, (dialog, choice) -> requestRoutes(choice == 0))
                .setNegativeButton("关闭", null).show();
    }

    private void requestRoutes(boolean improve) {
        if (onlineLibrary == null || !prepared || player.getDuration() <= 0) return;
        autoChecked = true;
        if (sourceWork == null) sourceWork = Executors.newSingleThreadExecutor();
        int revision = ++routeRevision, width = videoWidth, height = videoHeight, duration = player.getDuration();
        setRouteStatus(improve ? "正在后台核验高清源…" : "正在读取备用片源…");
        routeTask = sourceWork.submit(() -> {
            try {
                List<OnlineCatalog.Route> routes = onlineLibrary.online.routes(item);
                OnlinePlayback.Candidate best = improve ? OnlinePlayback.findBetter(routes, width, height, duration) : null;
                ui.post(() -> {
                    if (closed || revision != routeRevision) return;
                    routeTask = null;
                    if (!prepared) return;
                    if (!improve) chooseRoute(routes);
                    else if (best != null && player.getDuration() - player.getCurrentPosition() > 5000) {
                        switchRoute(best.route, best.route.name + " · " + best.quality());
                    } else setRouteStatus("继续播放当前片源");
                });
            } catch (InterruptedException cancelled) {
                Thread.currentThread().interrupt();
            } catch (Exception error) {
                ui.post(() -> {
                    if (closed || revision != routeRevision) return;
                    routeTask = null;
                    setRouteStatus("备用片源暂不可用");
                });
            }
        });
    }

    private void chooseRoute(List<OnlineCatalog.Route> routes) {
        List<OnlineCatalog.Route> choices = new ArrayList<>();
        choices.add(new OnlineCatalog.Route(item.optString("vodName", "影库原片源"), item.optString("onlineUrl"), true));
        choices.addAll(routes);
        String current = target.optString("url");
        String[] names = new String[choices.size()];
        int selected = -1;
        for (int i = 0; i < choices.size(); i++) {
            OnlineCatalog.Route option = choices.get(i);
            names[i] = option.name;
            if (option.url.equals(current)) selected = i;
        }
        setRouteStatus(target.optString("vodRoute"));
        new AlertDialog.Builder(activity).setTitle("本集片源").setSingleChoiceItems(names, selected, (dialog, choice) -> {
            dialog.dismiss();
            OnlineCatalog.Route selection = choices.get(choice);
            switchRoute(selection, selection.name);
        }).setNegativeButton("关闭", null).show();
    }

    private void switchRoute(OnlineCatalog.Route choice, String name) {
        if (!prepared || choice.url.equals(target.optString("url"))) return;
        try {
            double position = player.getCurrentPosition() / 1000.0;
            JSONObject next = new JSONObject().put("url", choice.url).put("position", position).put("vodRoute", name);
            rollback = new JSONObject(target.toString()).put("position", position);
            playAfterPrepare = player.isPlaying();
            sync(false);
            release();
            target = next;
            progress.setEnabled(false);
            prepare();
        } catch (org.json.JSONException ignored) { setRouteStatus("无法切换该片源"); }
    }

    private void cancelRoutes() {
        routeRevision++;
        if (routeTask != null) routeTask.cancel(true);
        routeTask = null;
    }

    void close() {
        if (closed) return;
        sync(ended);
        closed = true;
        cancelRoutes();
        if (sourceWork != null) sourceWork.shutdownNow();
        ui.removeCallbacksAndMessages(null);
        release();
        if (renderer != null) renderer.shutdown();
    }

    private void release() {
        video.setKeepScreenOn(false);
        prepared = false;
        setTransportEnabled(false);
        if (player != null) {
            player.reset();
            player.release();
            player = null;
        }
        closeSource(source);
        source = null;
    }

    private static void closeSource(android.media.MediaDataSource input) {
        if (input != null) try { input.close(); } catch (java.io.IOException ignored) { }
    }

    static String clock(long milliseconds) {
        long total = Math.max(0, milliseconds / 1000);
        return total >= 3600 ? String.format(Locale.ROOT, "%d:%02d:%02d", total / 3600, total / 60 % 60, total % 60)
                : String.format(Locale.ROOT, "%02d:%02d", total / 60, total % 60);
    }
}

package com.nebula.mediaplayer;

import android.content.res.ColorStateList;
import android.graphics.Color;
import android.media.AudioAttributes;
import android.media.MediaPlayer;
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
    private final TextView status, time, toggle, fullscreen;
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
        status.setPadding(activity.dp(18), 0, activity.dp(18), 0);
        video.addView(status, new FrameLayout.LayoutParams(-1, -1));
        video.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> fitVideo());
        video.setContentDescription("视频画面。轻触播放或暂停，双击切换全屏。");
        GestureDetector gestures = new GestureDetector(activity, new GestureDetector.SimpleOnGestureListener() {
            @Override public boolean onDown(MotionEvent event) { return true; }
            @Override public boolean onSingleTapConfirmed(MotionEvent event) { toggle(); return true; }
            @Override public boolean onDoubleTap(MotionEvent event) { activity.setFullscreen(!full); return true; }
        });
        video.setOnTouchListener((v, event) -> gestures.onTouchEvent(event));
        surface.getHolder().addCallback(new SurfaceHolder.Callback() {
            @Override public void surfaceCreated(SurfaceHolder holder) {
                surfaceReady = true;
                if (player != null) player.setDisplay(holder);
                else prepare();
            }
            @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) { fitVideo(); }
            @Override public void surfaceDestroyed(SurfaceHolder holder) {
                surfaceReady = false;
                if (player != null) player.setDisplay(null);
            }
        });

        progress = new SeekBar(activity);
        progress.setMax(1000);
        progress.setEnabled(false);
        progress.setContentDescription("播放进度");
        progress.setProgressTintList(ColorStateList.valueOf(MainActivity.ACCENT));
        view.addView(progress, new LinearLayout.LayoutParams(-1, activity.dp(32)));
        progress.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
            @Override public void onProgressChanged(SeekBar bar, int value, boolean fromUser) {
                if (fromUser && prepared) time.setText(clock((long) player.getDuration() * value / 1000) + " / " + clock(player.getDuration()));
            }
            @Override public void onStartTrackingTouch(SeekBar bar) { dragging = true; }
            @Override public void onStopTrackingTouch(SeekBar bar) {
                if (prepared) seek((long) player.getDuration() * bar.getProgress() / 1000);
                dragging = false;
            }
        });

        LinearLayout controls = activity.row();
        controls.setGravity(Gravity.CENTER_VERTICAL);
        controls.setPadding(activity.dp(8), 0, activity.dp(8), activity.dp(6));
        view.addView(controls, new LinearLayout.LayoutParams(-1, -2));
        LinearLayout info = activity.column();
        TextView title = activity.text(MainActivity.title(item) + MainActivity.episodeSuffix(item), 12, MainActivity.FG);
        title.setSingleLine();
        title.setEllipsize(android.text.TextUtils.TruncateAt.END);
        info.addView(title);
        time = activity.text("00:00", 11, MainActivity.MUTED);
        info.addView(time);
        controls.addView(info, new LinearLayout.LayoutParams(0, -2, 1));
        controls.addView(activity.action("−10秒", () -> jump(-10_000)));
        toggle = activity.action("暂停", this::toggle);
        controls.addView(toggle);
        controls.addView(activity.action("+10秒", () -> jump(10_000)));
        fullscreen = activity.action("全屏", () -> activity.setFullscreen(!full));
        controls.addView(fullscreen);
        ui.post(tick);
        open();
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
            next.setDisplay(surface.getHolder());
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
            next.setOnVideoSizeChangedListener((mp, w, h) -> { videoWidth = w; videoHeight = h; fitVideo(); });
            next.setOnPreparedListener(mp -> {
                if (closed || player != mp) return;
                prepared = true;
                lastSync = System.currentTimeMillis();
                progress.setEnabled(true);
                status.setVisibility(View.GONE);
                long resume = Math.round(target.optDouble("position", 0) * 1000);
                if (resume > 0 && resume < mp.getDuration()) seek(resume);
                if (activity.isVisible()) mp.start();
                update();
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
    }

    private void fitVideo() {
        if (videoWidth <= 0 || videoHeight <= 0 || video.getWidth() == 0 || video.getHeight() == 0) return;
        final float scale = Math.min((float) video.getWidth() / videoWidth, (float) video.getHeight() / videoHeight);
        final int width = Math.round(videoWidth * scale);
        final int height = Math.round(videoHeight * scale);
        FrameLayout.LayoutParams size = (FrameLayout.LayoutParams) surface.getLayoutParams();
        if (size.width == width && size.height == height) return;
        size.width = width;
        size.height = height;
        surface.setLayoutParams(size);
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
        toggle.setText(player.isPlaying() ? "暂停" : "播放");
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
        full = fullscreenMode;
        fullscreen.setText(fullscreenMode ? "退出全屏" : "全屏");
    }

    void close() {
        if (closed) return;
        sync(ended);
        closed = true;
        ui.removeCallbacksAndMessages(null);
        release();
    }

    private void release() {
        prepared = false;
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

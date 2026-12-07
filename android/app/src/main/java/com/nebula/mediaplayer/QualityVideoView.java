package com.nebula.mediaplayer;

import android.app.ActivityManager;
import android.content.Context;
import android.graphics.SurfaceTexture;
import android.opengl.GLES11Ext;
import android.opengl.GLES30;
import android.opengl.GLSurfaceView;
import android.view.Surface;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

final class QualityVideoView extends GLSurfaceView implements GLSurfaceView.Renderer {
    interface Listener {
        void ready(Surface decoderSurface);
        void applied(int mode, int width, int height, boolean anime4k);
        void qualityFallback();
        void unavailable();
    }

    static final String[] OPTIONS = {"1080p", "2K", "4K", "原画"};
    private static final int[] WIDTH = {1920, 2560, 3840}, HEIGHT = {1080, 1440, 2160};
    private static final String PREFIX = "#version 300 es\n";
    private static final String FRAGMENT = "precision highp float;\nin vec2 uv;\nout vec4 color;\n";
    private static final String VERTEX = PREFIX + "layout(location=0) in vec2 position;\nout vec2 uv;\n"
            + "void main(){uv=position*0.5+0.5;gl_Position=vec4(position,0,1);}";
    private static final String OES = PREFIX + "#extension GL_OES_EGL_image_external_essl3 : require\n" + FRAGMENT
            + "uniform samplerExternalOES video;uniform mat4 transform;uniform vec2 stepSize;uniform float strength;\n"
            + "vec4 pixel(vec2 p){return texture(video,(transform*vec4(clamp(p,0.0,1.0),0,1)).xy);}\n"
            + "void main(){vec4 p=pixel(uv);vec2 x=vec2(stepSize.x,0),y=vec2(0,stepSize.y);"
            + "vec3 avg=(pixel(uv+x).rgb+pixel(uv-x).rgb+pixel(uv+y).rgb+pixel(uv-y).rgb)*0.25;"
            + "color=vec4(clamp(p.rgb+(p.rgb-avg)*strength,0.0,1.0),1.0);}";
    private static final String BLIT = PREFIX + FRAGMENT + "uniform sampler2D image;"
            + "void main(){color=vec4(clamp(texture(image,uv).rgb,0.0,1.0),1.0);}";

    private final Listener listener;
    private final boolean useAnime4k;
    private final AtomicBoolean frameAvailable = new AtomicBoolean();
    private final float[] transform = new float[16];
    private final FloatBuffer quad = ByteBuffer.allocateDirect(32).order(ByteOrder.nativeOrder()).asFloatBuffer();
    private final Target[] work = {new Target(), new Target(), new Target()};
    private final Target doubled = new Target(), output = new Target();
    private SurfaceTexture decoderTexture;
    private Surface decoderSurface;
    private int externalTexture, externalProgram, blitProgram, vertexBuffer, maxTexture, viewWidth, viewHeight;
    private int sourceWidth, sourceHeight, mode;
    private boolean frame, anime4kFailed;
    private volatile boolean closed, failed;
    private List<Pass> restore, upscale;
    private String lastStatus = "";

    static boolean supported(Context context) {
        ActivityManager manager = (ActivityManager) context.getSystemService(Context.ACTIVITY_SERVICE);
        return manager != null && manager.getDeviceConfigurationInfo().reqGlEsVersion >= 0x30000;
    }

    QualityVideoView(Context context, boolean useAnime4k, Listener listener) {
        super(context);
        this.listener = listener;
        this.useAnime4k = useAnime4k;
        quad.put(new float[]{-1,-1, 1,-1, -1,1, 1,1}).position(0);
        setEGLContextClientVersion(3);
        setPreserveEGLContextOnPause(true);
        setRenderer(this);
        setRenderMode(RENDERMODE_WHEN_DIRTY);
    }

    void videoSize(int width, int height) {
        if (closed || failed) return;
        queueEvent(() -> { sourceWidth = width; sourceHeight = height; });
        requestRender();
    }

    void quality(int value) {
        if (closed || failed) return;
        queueEvent(() -> mode = value);
        requestRender();
    }

    void shutdown() {
        closed = true;
        queueEvent(this::releaseDecoder);
    }

    @Override public void onSurfaceCreated(GL10 ignored, EGLConfig config) {
        if (closed || failed) return;
        releaseDecoder();
        frame = false;
        frameAvailable.set(false);
        anime4kFailed = false;
        restore = null; upscale = null;
        lastStatus = "";
        for (Target target : work) target.forget();
        doubled.forget(); output.forget();
        try {
            externalProgram = program(OES);
            blitProgram = program(BLIT);
            int[] value = new int[1];
            GLES30.glGetIntegerv(GLES30.GL_MAX_TEXTURE_SIZE, value, 0);
            maxTexture = value[0];
            GLES30.glGenBuffers(1, value, 0);
            vertexBuffer = value[0];
            GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, vertexBuffer);
            GLES30.glBufferData(GLES30.GL_ARRAY_BUFFER, 32, quad, GLES30.GL_STATIC_DRAW);
            GLES30.glGenTextures(1, value, 0);
            externalTexture = value[0];
            configureTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, externalTexture);
            decoderTexture = new SurfaceTexture(externalTexture);
            decoderTexture.setOnFrameAvailableListener(texture -> {
                if (closed || failed) return;
                frameAvailable.set(true);
                requestRender();
            });
            decoderSurface = new Surface(decoderTexture);
            Surface surface = decoderSurface;
            post(() -> { if (!closed && !failed && surface.isValid()) listener.ready(surface); });
        } catch (Exception error) { fail(error); }
    }

    @Override public void onSurfaceChanged(GL10 ignored, int width, int height) {
        viewWidth = width; viewHeight = height;
        requestRender();
    }

    @Override public void onDrawFrame(GL10 ignored) {
        if (closed || failed || decoderTexture == null) return;
        try {
            if (frameAvailable.getAndSet(false)) {
                decoderTexture.updateTexImage();
                decoderTexture.getTransformMatrix(transform);
                frame = true;
            }
            if (!frame || sourceWidth < 2 || sourceHeight < 2 || viewWidth < 1 || viewHeight < 1) return;
            int width = sourceWidth, height = sourceHeight;
            if (mode < WIDTH.length) {
                int boundWidth = sourceWidth >= sourceHeight ? WIDTH[mode] : HEIGHT[mode];
                int boundHeight = sourceWidth >= sourceHeight ? HEIGHT[mode] : WIDTH[mode];
                double factor = Math.min((double) boundWidth / sourceWidth, (double) boundHeight / sourceHeight);
                width = Math.max(2, (int) Math.round(sourceWidth * factor));
                height = Math.max(2, (int) Math.round(sourceHeight * factor));
            }
            boolean anime = mode < WIDTH.length && useAnime4k && !anime4kFailed &&
                    width > sourceWidth && height > sourceHeight && sourceWidth <= 1920 && sourceHeight <= 1920;
            if (anime) {
                try {
                    if (restore == null) {
                        restore = load("Anime4K_Restore_CNN_Soft_S.glsl");
                        upscale = load("Anime4K_Upscale_CNN_x2_S.glsl");
                    }
                    // Bound intermediate textures on phones. All output modes still render at their selected size.
                    double limit = Math.min(1, 1280.0 / Math.max(sourceWidth, sourceHeight));
                    int inputWidth = Math.max(2, (int)Math.round(sourceWidth * limit));
                    int inputHeight = Math.max(2, (int)Math.round(sourceHeight * limit));
                    for (Target target : work) target.prepare(inputWidth, inputHeight, true);
                    renderExternal(work[0], 0);
                    Target restored = passes(restore, work[0]);
                    if (width * 5 > restored.width * 6 && height * 5 > restored.height * 6) {
                        doubled.prepare(inputWidth * 2, inputHeight * 2, true);
                        restored = passes(upscale, restored);
                    }
                    output.prepare(width, height, false);
                    blit(restored, output);
                } catch (Exception error) {
                    android.util.Log.w("Nebula", "Anime4K is unavailable on this GPU", error);
                    anime4kFailed = true;
                    for (Target target : work) target.clear();
                    doubled.clear();
                    anime = false;
                }
            }
            if (!anime) {
                if (mode == 3) renderExternal(null, 0);
                else {
                    output.prepare(width, height, false);
                    renderExternal(output, width > sourceWidth ? 0.28f : 0.0f);
                }
            }
            if (mode != 3) blit(output, null);
            String label = mode + ":" + width + ":" + height + ":" + anime;
            if (!label.equals(lastStatus)) {
                lastStatus = label;
                int selected = mode, w = width, h = height;
                boolean applied = anime;
                post(() -> { if (!closed && !failed) listener.applied(selected, w, h, applied); });
            }
        } catch (Exception error) {
            if (mode == 1 || mode == 2) {
                mode = 0;
                post(() -> { if (!closed && !failed) listener.qualityFallback(); });
                requestRender();
            } else fail(error);
        }
    }

    private List<Pass> load(String file) throws Exception {
        List<Pass> passes = new ArrayList<>();
        try (InputStream input = getContext().getAssets().open(file)) {
            String source = new String(SyncClient.read(input, 64000), StandardCharsets.UTF_8);
            for (String block : source.split("(?m)^//!DESC ")) {
                if (!block.contains("//!HOOK MAIN")) continue;
                Pass pass = new Pass();
                StringBuilder body = new StringBuilder();
                boolean code = false;
                for (String line : block.split("\\r?\\n")) {
                    if (line.startsWith("//!BIND ")) pass.binds.add(line.substring(8).trim());
                    if (line.startsWith("//!SAVE ")) pass.save = line.substring(8).trim();
                    if (line.startsWith("//!WIDTH ") && line.trim().endsWith(" 2 *")) pass.doubleSize = true;
                    if (line.startsWith("#") || line.startsWith("vec4")) code = true;
                    if (code) body.append(line).append('\n');
                }
                if (pass.binds.isEmpty() || pass.save == null || body.length() == 0) throw new java.io.IOException("Invalid Anime4K pass");
                StringBuilder fragment = new StringBuilder(PREFIX).append(FRAGMENT);
                for (String name : pass.binds) {
                    fragment.append("uniform sampler2D ").append(name).append("_image;\n");
                    fragment.append("#define ").append(name).append("_pos uv\n");
                    fragment.append("#define ").append(name).append("_size vec2(textureSize(").append(name).append("_image,0))\n");
                    fragment.append("#define ").append(name).append("_pt (1.0/").append(name).append("_size)\n");
                    fragment.append("#define ").append(name).append("_tex(p) texture(").append(name).append("_image,p)\n");
                    fragment.append("#define ").append(name).append("_texOff(p) texture(").append(name).append("_image,uv+vec2(p)*").append(name).append("_pt)\n");
                }
                pass.program = program(fragment.append(body).append("void main(){color=hook();}").toString());
                passes.add(pass);
            }
        }
        if (passes.isEmpty()) throw new java.io.IOException("Missing Anime4K passes");
        return passes;
    }

    private Target passes(List<Pass> passes, Target main) {
        Map<String, Target> textures = new HashMap<>();
        textures.put("MAIN", main);
        for (Pass pass : passes) {
            Target dest = pass.doubleSize ? doubled : null;
            if (dest == null) for (Target candidate : work) {
                if (candidate == main) continue;
                boolean used = false;
                for (String input : pass.binds) if (textures.get(input) == candidate) used = true;
                if (!used) { dest = candidate; break; }
            }
            if (dest == null) throw new IllegalStateException("Anime4K texture budget exceeded");
            bind(pass.program, dest);
            int slot = 0;
            for (String input : pass.binds) {
                Target layer = textures.get(input);
                if (layer == null) throw new IllegalStateException("Missing Anime4K texture");
                sampler(pass.program, input + "_image", GLES30.GL_TEXTURE_2D, layer.texture, slot++);
            }
            draw();
            textures.put(pass.save, dest);
        }
        return textures.get("MAIN");
    }

    private void renderExternal(Target target, float strength) {
        bind(externalProgram, target);
        sampler(externalProgram, "video", GLES11Ext.GL_TEXTURE_EXTERNAL_OES, externalTexture, 0);
        GLES30.glUniformMatrix4fv(GLES30.glGetUniformLocation(externalProgram, "transform"), 1, false, transform, 0);
        GLES30.glUniform2f(GLES30.glGetUniformLocation(externalProgram, "stepSize"), 1f/sourceWidth, 1f/sourceHeight);
        GLES30.glUniform1f(GLES30.glGetUniformLocation(externalProgram, "strength"), strength);
        draw();
    }

    private void blit(Target from, Target dest) {
        bind(blitProgram, dest);
        sampler(blitProgram, "image", GLES30.GL_TEXTURE_2D, from.texture, 0);
        draw();
    }

    private void bind(int program, Target target) {
        GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, target == null ? 0 : target.buffer);
        GLES30.glViewport(0, 0, target == null ? viewWidth : target.width, target == null ? viewHeight : target.height);
        GLES30.glUseProgram(program);
    }

    private void draw() {
        GLES30.glBindBuffer(GLES30.GL_ARRAY_BUFFER, vertexBuffer);
        GLES30.glVertexAttribPointer(0, 2, GLES30.GL_FLOAT, false, 0, 0);
        GLES30.glEnableVertexAttribArray(0);
        GLES30.glDrawArrays(GLES30.GL_TRIANGLE_STRIP, 0, 4);
    }

    private static void sampler(int program, String name, int type, int texture, int slot) {
        GLES30.glActiveTexture(GLES30.GL_TEXTURE0 + slot);
        GLES30.glBindTexture(type, texture);
        GLES30.glUniform1i(GLES30.glGetUniformLocation(program, name), slot);
    }

    private static void configureTexture(int type, int texture) {
        GLES30.glBindTexture(type, texture);
        GLES30.glTexParameteri(type, GLES30.GL_TEXTURE_MIN_FILTER, GLES30.GL_LINEAR);
        GLES30.glTexParameteri(type, GLES30.GL_TEXTURE_MAG_FILTER, GLES30.GL_LINEAR);
        GLES30.glTexParameteri(type, GLES30.GL_TEXTURE_WRAP_S, GLES30.GL_CLAMP_TO_EDGE);
        GLES30.glTexParameteri(type, GLES30.GL_TEXTURE_WRAP_T, GLES30.GL_CLAMP_TO_EDGE);
    }

    private static int program(String fragment) {
        int vertex = shader(GLES30.GL_VERTEX_SHADER, VERTEX);
        int pixel = shader(GLES30.GL_FRAGMENT_SHADER, fragment);
        int result = GLES30.glCreateProgram();
        GLES30.glAttachShader(result, vertex);
        GLES30.glAttachShader(result, pixel);
        GLES30.glBindAttribLocation(result, 0, "position");
        GLES30.glLinkProgram(result);
        GLES30.glDeleteShader(vertex); GLES30.glDeleteShader(pixel);
        int[] status = new int[1];
        GLES30.glGetProgramiv(result, GLES30.GL_LINK_STATUS, status, 0);
        if (status[0] == 0) {
            String error = GLES30.glGetProgramInfoLog(result);
            GLES30.glDeleteProgram(result);
            throw new IllegalStateException(error);
        }
        return result;
    }

    private static int shader(int type, String source) {
        int id = GLES30.glCreateShader(type);
        GLES30.glShaderSource(id, source);
        GLES30.glCompileShader(id);
        int[] status = new int[1];
        GLES30.glGetShaderiv(id, GLES30.GL_COMPILE_STATUS, status, 0);
        if (status[0] == 0) {
            String error = GLES30.glGetShaderInfoLog(id);
            GLES30.glDeleteShader(id);
            throw new IllegalStateException(error);
        }
        return id;
    }

    private void releaseDecoder() {
        if (decoderSurface != null) { decoderSurface.release(); decoderSurface = null; }
        if (decoderTexture != null) { decoderTexture.release(); decoderTexture = null; }
    }

    private void fail(Exception error) {
        android.util.Log.w("Nebula", "Switching from GPU video rendering to system playback", error);
        failed = true;
        post(() -> { if (!closed) listener.unavailable(); });
    }

    private static final class Pass {
        final List<String> binds = new ArrayList<>();
        String save;
        boolean doubleSize;
        int program;
    }

    private final class Target {
        int width, height, texture, buffer;
        void forget() { width = height = texture = buffer = 0; }
        void clear() {
            if (texture != 0) GLES30.glDeleteTextures(1, new int[]{texture}, 0);
            if (buffer != 0) GLES30.glDeleteFramebuffers(1, new int[]{buffer}, 0);
            forget();
        }
        void prepare(int w, int h, boolean floating) {
            if (width == w && height == h && buffer != 0) return;
            clear();
            if (w > maxTexture || h > maxTexture) throw new IllegalStateException("Video exceeds the GPU texture limit");
            int[] id = new int[1];
            GLES30.glGenTextures(1, id, 0);
            texture = id[0];
            configureTexture(GLES30.GL_TEXTURE_2D, texture);
            GLES30.glTexImage2D(GLES30.GL_TEXTURE_2D, 0, floating ? GLES30.GL_RGBA16F : GLES30.GL_RGBA8,
                    w, h, 0, GLES30.GL_RGBA, floating ? GLES30.GL_HALF_FLOAT : GLES30.GL_UNSIGNED_BYTE, null);
            GLES30.glGenFramebuffers(1, id, 0);
            buffer = id[0];
            GLES30.glBindFramebuffer(GLES30.GL_FRAMEBUFFER, buffer);
            GLES30.glFramebufferTexture2D(GLES30.GL_FRAMEBUFFER, GLES30.GL_COLOR_ATTACHMENT0, GLES30.GL_TEXTURE_2D, texture, 0);
            if (GLES30.glCheckFramebufferStatus(GLES30.GL_FRAMEBUFFER) != GLES30.GL_FRAMEBUFFER_COMPLETE) {
                clear();
                throw new IllegalStateException("Unable to allocate video texture");
            }
            width = w; height = h;
        }
    }
}

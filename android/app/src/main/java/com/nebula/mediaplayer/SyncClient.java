package com.nebula.mediaplayer;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaDataSource;
import android.util.Base64;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URI;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import java.util.Locale;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.X509TrustManager;

final class SyncClient implements LibraryClient {
    private static final String PAIR_PREFIX = "nebula://pair/";
    private final URI base;
    private final String token;
    private final SSLSocketFactory socketFactory;
    private final byte[] fingerprint;

    SyncClient(String code) throws Exception {
        if (!code.startsWith(PAIR_PREFIX) || code.length() > 2048) {
            throw new IOException("请粘贴桌面版生成的星云配对码");
        }
        JSONObject data;
        try {
            data = new JSONObject(new String(Base64.decode(code.substring(PAIR_PREFIX.length()), Base64.URL_SAFE | Base64.NO_WRAP),
                    StandardCharsets.UTF_8));
        } catch (Exception malformed) { throw new IOException("配对码格式无效"); }
        base = URI.create(data.optString("url"));
        token = data.optString("token");
        String pin = data.optString("sha256");
        if (data.optInt("v") != 1 || !"https".equals(base.getScheme()) || !privateAddress(base.getHost())
                || base.getPort() < 1 || base.getRawQuery() != null || base.getRawFragment() != null
                || base.getUserInfo() != null || !base.getRawPath().isEmpty()
                || !token.matches("[A-Za-z0-9_-]{43}") || !pin.matches("[a-fA-F0-9]{64}")) {
            throw new IOException("配对码格式无效");
        }
        fingerprint = new byte[32];
        for (int i = 0; i < fingerprint.length; i++) fingerprint[i] = (byte) Integer.parseInt(pin.substring(i * 2, i * 2 + 2), 16);
        SSLContext ssl = SSLContext.getInstance("TLS");
        ssl.init(null, new X509TrustManager[]{new X509TrustManager() {
            @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
            @Override public void checkClientTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                throw new CertificateException("No client certificate");
            }
            @Override public void checkServerTrusted(X509Certificate[] chain, String authType) throws CertificateException {
                if (chain == null || chain.length == 0) throw new CertificateException("Missing certificate");
                X509Certificate leaf = chain[0];
                leaf.checkValidity();
                try {
                    byte[] actual = MessageDigest.getInstance("SHA-256").digest(leaf.getEncoded());
                    if (!MessageDigest.isEqual(actual, fingerprint)) throw new CertificateException("Nebula pairing fingerprint mismatch");
                } catch (java.security.NoSuchAlgorithmException error) { throw new CertificateException(error); }
            }
        }}, null);
        socketFactory = ssl.getSocketFactory();
    }

    private static boolean privateAddress(String host) {
        if (host == null || !host.matches("[0-9]{1,3}(\\.[0-9]{1,3}){3}")) return false;
        String[] parts = host.split("\\.");
        for (String part : parts) if (Integer.parseInt(part) > 255) return false;
        int a = Integer.parseInt(parts[0]);
        int b = Integer.parseInt(parts[1]);
        return host.equals("127.0.0.1") || a == 10 || (a == 192 && b == 168) || (a == 172 && b >= 16 && b <= 31);
    }

    static String query(String value) {
        try { return URLEncoder.encode(value, "UTF-8"); }
        catch (java.io.UnsupportedEncodingException impossible) { throw new AssertionError(impossible); }
    }

    private HttpsURLConnection open(String path) throws IOException {
        if (!path.startsWith("/v1/")) throw new IOException("Invalid sync route");
        HttpsURLConnection connection = (HttpsURLConnection) new URL(base.toString() + path).openConnection();
        connection.setSSLSocketFactory(socketFactory);
        connection.setRequestProperty("Authorization", "Bearer " + token);
        connection.setInstanceFollowRedirects(false);
        connection.setConnectTimeout(4500);
        connection.setReadTimeout(14000);
        return connection;
    }

    @Override public JSONObject get(String path) throws Exception { return request(path, null); }
    @Override public JSONObject post(String path, JSONObject body) throws Exception { return request(path, body); }

    private JSONObject request(String path, JSONObject request) throws Exception {
        HttpsURLConnection connection = open(path);
        try {
            if (request != null) {
                byte[] bytes = request.toString().getBytes(StandardCharsets.UTF_8);
                connection.setRequestMethod("POST");
                connection.setDoOutput(true);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream stream = connection.getOutputStream()) { stream.write(bytes); }
            }
            int status = connection.getResponseCode();
            try (InputStream stream = status < 300 ? connection.getInputStream() : connection.getErrorStream()) {
                if (stream == null) throw new IOException("电脑未返回有效响应");
                JSONObject result = new JSONObject(new String(read(stream, 4_000_000), StandardCharsets.UTF_8));
                if (status >= 300) throw new IOException(result.optString("error", "电脑暂时无法读取影库"));
                return result;
            }
        } catch (javax.net.ssl.SSLException error) {
            throw new IOException("电脑证书校验失败，请重新配对", error);
        } catch (java.net.SocketTimeoutException | java.net.ConnectException error) {
            throw new IOException("连接不到电脑。请确认同一局域网和桌面端手机同步已开启。", error);
        } finally { connection.disconnect(); }
    }

    @Override public Bitmap artwork(String artworkId, String poster) {
        if (poster.startsWith("https://image.tmdb.org/")) {
            try {
                HttpsURLConnection publicImage = (HttpsURLConnection) new URL(poster).openConnection();
                publicImage.setInstanceFollowRedirects(false);
                publicImage.setConnectTimeout(3500);
                publicImage.setReadTimeout(5500);
                try {
                    if (publicImage.getResponseCode() == 200) try (InputStream stream = publicImage.getInputStream()) {
                        Bitmap bitmap = decodeImage(read(stream, 2_000_000));
                        if (bitmap != null) return bitmap;
                    }
                } finally { publicImage.disconnect(); }
            } catch (Exception ignored) { }
        }
        if (artworkId.isEmpty()) return null;
        try {
            HttpsURLConnection local = open("/v1/artwork?id=" + query(artworkId));
            try {
                if (local.getResponseCode() == 200) try (InputStream stream = local.getInputStream()) {
                    return decodeImage(read(stream, 5_000_000));
                }
            } finally { local.disconnect(); }
        } catch (Exception ignored) { }
        return null;
    }

    static Bitmap decodeImage(byte[] bytes) {
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
        options.inJustDecodeBounds = false;
        options.inSampleSize = 1;
        while (Math.max(options.outHeight, options.outWidth) / options.inSampleSize > 900) options.inSampleSize *= 2;
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
    }

    static byte[] read(InputStream stream, int limit) throws IOException {
        ByteArrayOutputStream result = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        for (int count; (count = stream.read(buffer)) != -1;) {
            if (result.size() + count > limit) throw new IOException("电脑响应过大");
            result.write(buffer, 0, count);
        }
        return result.toByteArray();
    }

    @Override public RangeMedia mediaSource(String streamPath) { return new RangeMedia(streamPath); }

    final class RangeMedia extends MediaDataSource {
        private static final int BLOCK = 1024 * 1024;
        private final String path;
        private long size = -1;
        private long cacheStart = -1;
        private byte[] cache = new byte[0];
        private volatile HttpsURLConnection active;
        private volatile boolean closed;

        RangeMedia(String path) { this.path = path; }

        @Override public synchronized long getSize() throws IOException {
            if (size < 0) fill(0);
            return size;
        }

        @Override public synchronized int readAt(long position, byte[] buffer, int offset, int count) throws IOException {
            if (closed || position < 0) return -1;
            if (count == 0) return 0;
            if (size >= 0 && position >= size) return -1;
            if (position < cacheStart || position >= cacheStart + cache.length) fill(position);
            int index = (int) (position - cacheStart);
            int length = Math.min(count, cache.length - index);
            if (length <= 0) return -1;
            System.arraycopy(cache, index, buffer, offset, length);
            return length;
        }

        private void fill(long position) throws IOException {
            if (closed) throw new IOException("播放已关闭");
            HttpsURLConnection next = open(path);
            active = next;
            try {
                next.setRequestProperty("Range", "bytes=" + position + "-" + (position + BLOCK - 1));
                next.setRequestProperty("Accept-Encoding", "identity");
                int status = next.getResponseCode();
                if (status == 416) {
                    cacheStart = position;
                    cache = new byte[0];
                    return;
                }
                if (status != 206) throw new IOException("存储源不支持分段播放");
                String range = next.getHeaderField("Content-Range");
                if (range == null || !range.matches("bytes " + position + "-[0-9]+/[0-9]+")) {
                    throw new IOException("存储源没有返回有效的分段");
                }
                size = Long.parseLong(range.substring(range.lastIndexOf('/') + 1));
                try (InputStream stream = next.getInputStream()) { cache = read(stream, BLOCK); }
                cacheStart = position;
            } finally {
                active = null;
                next.disconnect();
            }
        }

        @Override public void close() {
            closed = true;
            HttpsURLConnection connection = active;
            if (connection != null) connection.disconnect();
        }
    }
}

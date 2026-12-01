package com.nebula.mediaplayer;

import android.graphics.Bitmap;
import android.media.MediaDataSource;
import org.json.JSONObject;
import java.io.IOException;

interface LibraryClient {
    JSONObject get(String path) throws Exception;
    JSONObject post(String path, JSONObject body) throws Exception;
    Bitmap artwork(String id, String poster);
    default MediaDataSource mediaSource(String path) throws IOException {
        throw new IOException("此来源没有分段地址");
    }
}

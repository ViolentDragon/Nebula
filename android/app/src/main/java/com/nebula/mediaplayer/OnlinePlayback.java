package com.nebula.mediaplayer;

import android.media.MediaPlayer;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

final class OnlinePlayback {
    static final class Candidate {
        final OnlineCatalog.Route route;
        final int width, height;
        Candidate(OnlineCatalog.Route route, int width, int height) {
            this.route = route; this.width = width; this.height = height;
        }
        long pixels() { return (long) width * height; }
        String quality() {
            int side = Math.max(width, height);
            return side >= 3840 ? "4K" : side >= 2560 ? "2K" : height + "p";
        }
    }

    static boolean fullHd(int width, int height) {
        int shortSide = Math.min(width, height);
        return shortSide >= 1080 || (shortSide >= 720 && Math.max(width, height) >= 1920);
    }

    static Candidate findBetter(List<OnlineCatalog.Route> routes, int width, int height, int duration) throws InterruptedException {
        Candidate best = null;
        long limit = android.os.SystemClock.elapsedRealtime() + 18000;
        for (OnlineCatalog.Route route : routes) {
            if (Thread.interrupted()) throw new InterruptedException();
            long left = limit - android.os.SystemClock.elapsedRealtime();
            if (left <= 0) break;
            if (!route.verifiedEdition) continue;
            Candidate candidate = inspect(route, duration, Math.min(left, 4000));
            if (candidate != null && fullHd(candidate.width, candidate.height) && candidate.pixels() > (long)width * height &&
                    (best == null || candidate.pixels() > best.pixels())) best = candidate;
            if (best != null && Math.max(best.width, best.height) >= 3840) break;
        }
        return best;
    }

    private static Candidate inspect(OnlineCatalog.Route route, int duration, long timeout) throws InterruptedException {
        MediaPlayer player = new MediaPlayer();
        try {
            CountDownLatch prepared = new CountDownLatch(1);
            Candidate[] result = new Candidate[1];
            player.setOnErrorListener((mp, what, extra) -> { prepared.countDown(); return true; });
            player.setOnPreparedListener(mp -> {
                int length = mp.getDuration();
                if (length > 0 && Math.abs((long) length - duration) <= Math.max(30000, duration / 12)) {
                    result[0] = new Candidate(route, mp.getVideoWidth(), mp.getVideoHeight());
                }
                prepared.countDown();
            });
            player.setDataSource(route.url);
            player.prepareAsync();
            return prepared.await(timeout, TimeUnit.MILLISECONDS) ? result[0] : null;
        } catch (java.io.IOException | RuntimeException ignored) {
            return null;
        } finally { player.release(); }
    }
}

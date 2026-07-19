package com.defire.toolbox;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.job.JobInfo;
import android.app.job.JobScheduler;
import android.content.ComponentName;
import android.content.Context;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.zip.GZIPInputStream;

public class MainActivity extends Activity {

    private WebView web;

    // Native scheduler: drives the on-device ML pipeline on an interval.
    private static final long PIPELINE_INTERVAL_MS = 10 * 60 * 1000;
    private final Handler sched = new Handler(Looper.getMainLooper());
    private final Runnable pipelineTick = new Runnable() {
        @Override public void run() {
            if (web != null) {
                web.evaluateJavascript(
                    "window.HNK && HNK.pipeline && HNK.pipeline.run && HNK.pipeline.run('native-schedule')", null);
            }
            sched.postDelayed(this, PIPELINE_INTERVAL_MS);
        }
    };

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#0d1117"));

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setLoadWithOverviewMode(true);
        s.setUseWideViewPort(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        if (Build.VERSION.SDK_INT >= 26) {
            s.setSafeBrowsingEnabled(false);
        }

        // Kiosk: never let the WebView navigate away from our app shell.
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String u = request.getUrl().toString();
                return !u.startsWith("file:///android_asset/");
            }
        });

        web.addJavascriptInterface(new Bridge(), "Android");
        setContentView(web);

        web.loadUrl("file:///android_asset/index.html");

        // First native pipeline run ~60s after launch, then every interval.
        sched.postDelayed(pipelineTick, 60 * 1000);

        scheduleBackgroundRetrain();
        goImmersive();
    }

    /** Periodic background retrain via framework JobScheduler (runs when app is closed). */
    private void scheduleBackgroundRetrain() {
        try {
            JobScheduler js = (JobScheduler) getSystemService(Context.JOB_SCHEDULER_SERVICE);
            if (js == null) return;
            JobInfo job = new JobInfo.Builder(1001, new ComponentName(this, BackgroundPipelineJob.class))
                    .setPeriodic(15 * 60 * 1000)
                    .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                    .setPersisted(true)
                    .build();
            js.schedule(job);
        } catch (Throwable ignored) {}
    }

    @Override
    protected void onDestroy() {
        sched.removeCallbacks(pipelineTick);
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) goImmersive();
    }

    private void goImmersive() {
        View d = getWindow().getDecorView();
        d.setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY);
    }

    @Override
    public void onBackPressed() {
        // Let the web app consume back (close panels) before exiting.
        web.evaluateJavascript("window.__onAndroidBack && window.__onAndroidBack()", value -> {
            if (!"true".equals(value)) finish();
        });
    }

    /** JS <-> native bridge. Async HTTP GET so the JS UI thread never blocks. */
    private class Bridge {
        // Shared state with the background job (event log, saves, discover, model).
        @JavascriptInterface
        public void saveState(String key, String json) {
            try { BackgroundPipelineJob.write(BackgroundPipelineJob.stateFile(getFilesDir(), key), json); } catch (Throwable ignored) {}
        }
        @JavascriptInterface
        public String loadState(String key) {
            try { return BackgroundPipelineJob.read(BackgroundPipelineJob.stateFile(getFilesDir(), key)); } catch (Throwable t) { return null; }
        }

        @JavascriptInterface
        public void httpGet(final String url, final String reqId) {
            new Thread(() -> {
                boolean ok = true;
                String body;
                try {
                    body = fetch(url);
                } catch (Throwable t) {
                    ok = false;
                    body = String.valueOf(t.getMessage());
                }
                final boolean fok = ok;
                final String fbody = body;
                runOnUiThread(() -> {
                    String js = "window.__nativeResolve("
                            + JSONObject.quote(reqId) + ","
                            + (fok ? "true" : "false") + ","
                            + JSONObject.quote(fbody) + ")";
                    web.evaluateJavascript(js, null);
                });
            }).start();
        }

        private String fetch(String urlStr) throws Exception {
            HttpURLConnection c = null;
            int redirects = 0;
            while (true) {
                URL url = new URL(urlStr);
                c = (HttpURLConnection) url.openConnection();
                c.setInstanceFollowRedirects(false);
                c.setConnectTimeout(12000);
                c.setReadTimeout(15000);
                c.setRequestProperty("User-Agent",
                        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36");
                c.setRequestProperty("Accept", "text/html,application/xhtml+xml,*/*");
                c.setRequestProperty("Accept-Encoding", "gzip");
                int code = c.getResponseCode();
                if (code >= 300 && code < 400 && redirects < 5) {
                    String loc = c.getHeaderField("Location");
                    c.disconnect();
                    if (loc == null) throw new Exception("redirect without location");
                    if (loc.startsWith("/")) {
                        URL base = new URL(urlStr);
                        loc = base.getProtocol() + "://" + base.getHost() + loc;
                    }
                    urlStr = loc;
                    redirects++;
                    continue;
                }
                InputStream in = (code >= 400) ? c.getErrorStream() : c.getInputStream();
                if (in == null) throw new Exception("http " + code);
                String enc = c.getContentEncoding();
                if (enc != null && enc.toLowerCase().contains("gzip")) {
                    in = new GZIPInputStream(in);
                }
                StringBuilder sb = new StringBuilder();
                BufferedReader r = new BufferedReader(new InputStreamReader(in, "UTF-8"));
                char[] buf = new char[8192];
                int n;
                int cap = 3_000_000; // safety cap ~3MB
                while ((n = r.read(buf)) != -1) {
                    sb.append(buf, 0, n);
                    if (sb.length() > cap) break;
                }
                r.close();
                c.disconnect();
                return sb.toString();
            }
        }
    }
}

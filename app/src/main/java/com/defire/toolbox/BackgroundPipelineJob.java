package com.defire.toolbox;

import android.app.job.JobParameters;
import android.app.job.JobService;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.zip.GZIPInputStream;

/**
 * Background retrain of the behavioral model — runs even when the app is closed.
 * Java port of pipeline.js: reads the shared event log, builds a TreeMap
 * (red-black BST) feature store, trains implicit-feedback log-odds weights,
 * scores the live HN pool, and writes discover/model/modelw JSON for the UI.
 */
public class BackgroundPipelineJob extends JobService {

    private static final String HN = "https://hacker-news.firebaseio.com/v0/";
    private static final double HALFLIFE = 7 * 86400.0;

    @Override
    public boolean onStartJob(final JobParameters params) {
        new Thread(() -> {
            try { runPipeline(getFilesDir()); } catch (Throwable ignored) {}
            jobFinished(params, false);
        }).start();
        return true; // work continues on the thread
    }

    @Override
    public boolean onStopJob(JobParameters params) { return false; }

    /* ---------- shared state files ---------- */
    static String safe(String k) { return k == null ? "x" : k.replaceAll("[^a-zA-Z0-9_]", ""); }
    static File stateFile(File filesDir, String key) {
        File d = new File(filesDir, "state"); if (!d.exists()) d.mkdirs();
        return new File(d, safe(key) + ".json");
    }
    static String read(File f) {
        try {
            if (f == null || !f.exists()) return null;
            InputStream in = new java.io.FileInputStream(f);
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[8192]; int n;
            while ((n = in.read(b)) != -1) bo.write(b, 0, n);
            in.close(); return bo.toString("UTF-8");
        } catch (Throwable t) { return null; }
    }
    static void write(File f, String s) {
        try { FileOutputStream o = new FileOutputStream(f); o.write(s.getBytes("UTF-8")); o.close(); } catch (Throwable ignored) {}
    }

    /* ---------- tokenization ---------- */
    private static final Set<String> STOP = new HashSet<>();
    static {
        for (String w : ("the and for with that this from your have will show ask tell using use new does can not but out get more most just like also has had into over about which who").split(" ")) STOP.add(w);
    }
    static List<String> tokens(String s) {
        List<String> out = new ArrayList<>();
        if (s == null) return out;
        for (String w : s.toLowerCase().split("[^a-z0-9]+")) if (w.length() >= 4 && !STOP.contains(w)) out.add(w);
        return out;
    }
    static String domainOf(String url) {
        try { String h = new URL(url).getHost(); return h.startsWith("www.") ? h.substring(4) : h; } catch (Throwable t) { return ""; }
    }

    /* ---------- pipeline ---------- */
    static void runPipeline(File filesDir) throws Exception {
        String evStr = read(stateFile(filesDir, "events"));
        if (evStr == null) return;
        JSONArray events = new JSONArray(evStr);
        if (events.length() < 5) return;

        // Feature store: TreeMap == balanced (red-black) BST. value = [imp,open,dwell,save,hl,sum,last]
        TreeMap<String, double[]> store = new TreeMap<>();
        long now = System.currentTimeMillis() / 1000L;
        for (int i = 0; i < events.length(); i++) {
            JSONObject ev = events.optJSONObject(i); if (ev == null) continue;
            long ts = ev.optLong("ts", now);
            double decay = Math.pow(0.5, (now - ts) / HALFLIFE);
            String type = ev.optString("t", "");
            String dom = ev.optString("dom", "");
            List<String> feats = new ArrayList<>();
            if (!dom.isEmpty()) feats.add("dom:" + dom);
            for (String t : tokens(ev.optString("ti", ""))) feats.add("kw:" + t);
            double ms = ev.optDouble("ms", 0);
            for (String k : feats) {
                double[] v = store.get(k); if (v == null) { v = new double[7]; store.put(k, v); }
                if (type.equals("impression")) v[0] += decay;
                else if (type.equals("open")) v[1] += decay;
                else if (type.equals("dwell")) v[2] += (ms / 1000.0) * decay;
                else if (type.equals("save")) v[3] += decay;
                else if (type.equals("highlight")) v[4] += decay;
                else if (type.equals("summarize")) v[5] += decay;
                if (ts > v[6]) v[6] = ts;
            }
        }

        // Train: implicit-feedback log-odds weights
        TreeMap<String, Double> weights = new TreeMap<>();
        for (Map.Entry<String, double[]> e : store.entrySet()) {
            double[] v = e.getValue();
            double pos = v[1] + 2 * v[3] + 2.5 * v[4] + 1.5 * v[5] + Math.min(v[2] / 30.0, 4);
            double neg = Math.max(0, v[0] - v[1]);
            weights.put(e.getKey(), Math.log((pos + 0.5) / (neg + 0.5)));
        }

        // Saved-set exclusion (mirrored from the UI)
        Set<Integer> saved = new HashSet<>();
        String savesStr = read(stateFile(filesDir, "saves"));
        if (savesStr != null) {
            try { JSONArray sa = new JSONArray(savesStr); for (int i = 0; i < sa.length(); i++) saved.add(sa.getJSONObject(i).optInt("id")); } catch (Throwable ignored) {}
        }
        // Seen-set exclusion — never resurface stories already shown/opened
        Set<Integer> seen = new HashSet<>();
        String seenStr = read(stateFile(filesDir, "seen"));
        if (seenStr != null) {
            try { JSONArray se = new JSONArray(seenStr); for (int i = 0; i < se.length(); i++) seen.add(se.getInt(i)); } catch (Throwable ignored) {}
        }

        // Candidate pool
        LinkedHashSet<Integer> pool = new LinkedHashSet<>();
        addIds(pool, httpGet(HN + "topstories.json"), 150);
        addIds(pool, httpGet(HN + "beststories.json"), 100);
        addIds(pool, httpGet(HN + "newstories.json"), 80);

        List<double[]> ranked = new ArrayList<>(); // [id, score]
        int fetched = 0;
        for (Integer id : pool) {
            if (fetched >= 180) break;
            if (saved.contains(id) || seen.contains(id)) continue;
            String is = httpGet(HN + "item/" + id + ".json"); if (is == null) continue;
            fetched++;
            JSONObject it; try { it = new JSONObject(is); } catch (Throwable t) { continue; }
            String title = it.optString("title", ""); if (title.isEmpty()) continue;
            String url = it.optString("url", "");
            double sc = 0;
            if (!url.isEmpty()) { Double w = weights.get("dom:" + domainOf(url)); if (w != null) sc += w; }
            for (String t : tokens(title)) { Double w = weights.get("kw:" + t); if (w != null) sc += w; }
            if (sc > 0.05) ranked.add(new double[]{id, sc});
        }
        Collections.sort(ranked, (a, b) -> Double.compare(b[1], a[1]));

        // Persist discover list
        JSONArray ids = new JSONArray();
        for (int i = 0; i < Math.min(40, ranked.size()); i++) ids.put((int) ranked.get(i)[0]);
        JSONObject disc = new JSONObject();
        disc.put("at", System.currentTimeMillis()); disc.put("reason", "background-job"); disc.put("ids", ids);
        write(stateFile(filesDir, "discover"), disc.toString());

        // Persist compact weights + interpretable model
        List<Map.Entry<String, Double>> sorted = new ArrayList<>(weights.entrySet());
        Collections.sort(sorted, (a, b) -> Double.compare(Math.abs(b.getValue()), Math.abs(a.getValue())));
        JSONObject wobj = new JSONObject();
        JSONArray top = new JSONArray();
        for (int i = 0; i < sorted.size() && i < 300; i++) wobj.put(sorted.get(i).getKey(), Math.round(sorted.get(i).getValue() * 1000) / 1000.0);
        int t = 0;
        for (Map.Entry<String, Double> e : sorted) {
            if (t >= 8) break; if (e.getValue() <= 0) continue;
            top.put(new JSONObject().put("k", e.getKey()).put("w", Math.round(e.getValue() * 100) / 100.0)); t++;
        }
        write(stateFile(filesDir, "modelw"), wobj.toString());
        JSONObject model = new JSONObject();
        model.put("at", System.currentTimeMillis()).put("size", store.size()).put("events", events.length()).put("top", top).put("bg", true);
        write(stateFile(filesDir, "model"), model.toString());
    }

    private static void addIds(LinkedHashSet<Integer> pool, String json, int n) {
        if (json == null) return;
        try { JSONArray a = new JSONArray(json); for (int i = 0; i < a.length() && i < n; i++) pool.add(a.getInt(i)); } catch (Throwable ignored) {}
    }

    /* ---------- http ---------- */
    static String httpGet(String urlStr) {
        HttpURLConnection c = null;
        try {
            URL url = new URL(urlStr);
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(10000); c.setReadTimeout(12000);
            c.setRequestProperty("Accept-Encoding", "gzip");
            int code = c.getResponseCode();
            InputStream in = (code >= 400) ? c.getErrorStream() : c.getInputStream();
            if (in == null) return null;
            String enc = c.getContentEncoding();
            if (enc != null && enc.toLowerCase().contains("gzip")) in = new GZIPInputStream(in);
            ByteArrayOutputStream bo = new ByteArrayOutputStream();
            byte[] b = new byte[8192]; int nn;
            while ((nn = in.read(b)) != -1) bo.write(b, 0, nn);
            in.close(); return bo.toString("UTF-8");
        } catch (Throwable t) { return null; }
        finally { if (c != null) c.disconnect(); }
    }
}

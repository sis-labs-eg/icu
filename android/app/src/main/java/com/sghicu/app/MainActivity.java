package com.sghicu.app;

import android.Manifest;
import android.content.ContentValues;
import android.content.pm.PackageManager;
import android.graphics.Canvas;
import android.graphics.pdf.PdfDocument;
import android.media.AudioManager;
import android.media.MediaRecorder;
import android.util.Base64;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.print.PageRange;
import android.print.PrintAttributes;
import android.print.PrintDocumentAdapter;
import android.print.PrintDocumentInfo;
import android.print.PrintManager;
import android.content.Context;
import android.provider.MediaStore;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.view.View;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * v0.20.3
 *
 * 1) Voice notes: RECORD_AUDIO in the manifest plus a chrome client that answers
 *    the page's onPermissionRequest. Without them getUserMedia fails inside the
 *    APK while the same page works in a browser. The grant is requested at the
 *    moment the page asks for the microphone, never at launch.
 *
 * 2) Report: the app could only share the printable HTML. window.SGHNative.savePdf
 *    renders the same HTML with the WebView print engine and writes a real PDF into
 *    the phone's Downloads folder. If the direct write fails, the Android print
 *    dialog opens, where "Save as PDF" produces the same file.
 */
public class MainActivity extends BridgeActivity {

    private static final int REQ_MIC = 7101;
    private MediaRecorder nativeRec;
    private java.io.File nativeRecFile;
    private static final String RES_AUDIO = "android.webkit.resource.AUDIO_CAPTURE";

    private PermissionRequest pendingAudio;

    // v0.20.7: the page shows this line on screen, so the microphone failure on the owner's
    // phone can be read from a screenshot. Temporary: removed with the diagnostic UI.
    private static final StringBuilder MIC_LOG = new StringBuilder();

    private static void micNote(String s) {
        synchronized (MIC_LOG) {
            if (MIC_LOG.length() > 700) MIC_LOG.setLength(0);
            if (MIC_LOG.length() > 0) MIC_LOG.append(" ; ");
            MIC_LOG.append(s);
        }
    }

    private static boolean appOrigin(String o) {
        if (o == null) return false;
        String x = o.toLowerCase();
        return x.startsWith("https://localhost") || x.startsWith("http://localhost")
                || x.startsWith("file://") || x.startsWith("capacitor://localhost");
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        Bridge bridge = getBridge();
        if (bridge == null || bridge.getWebView() == null) return;

        bridge.getWebView().setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override
            public void onPermissionRequest(final PermissionRequest request) {
                final String origin = String.valueOf(request.getOrigin());
                StringBuilder res = new StringBuilder();
                boolean wantsAudio = false;
                for (String r : request.getResources()) {
                    if (res.length() > 0) res.append(",");
                    res.append(String.valueOf(r).replace("android.webkit.resource.", ""));
                    if (RES_AUDIO.equals(r)) wantsAudio = true;
                }
                final boolean hasPerm = ContextCompat.checkSelfPermission(MainActivity.this,
                        Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
                micNote("ask org=" + origin.replace("https://", "").replace("http://", "")
                        + " res=" + res + " perm=" + (hasPerm ? "y" : "n"));
                if (!wantsAudio) {
                    super.onPermissionRequest(request);
                    return;
                }
                if (!appOrigin(origin)) {
                    // Only the app's own page gets the microphone.
                    micNote("deny origin");
                    request.deny();
                    return;
                }
                if (hasPerm) {
                    request.grant(request.getResources());
                    micNote("grant");
                } else {
                    pendingAudio = request;
                    micNote("asking android");
                    ActivityCompat.requestPermissions(MainActivity.this,
                            new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
                }
            }
        });

        // v0.20.7: the page asks what the Android side saw for the microphone.
        bridge.getWebView().getSettings().setMediaPlaybackRequiresUserGesture(false);

        bridge.getWebView().addJavascriptInterface(new Object() {
            @JavascriptInterface
            public String micLog() {
                synchronized (MIC_LOG) { return MIC_LOG.toString(); }
            }

            @JavascriptInterface
            public String recStart() {
                return MainActivity.this.recStart();
            }

            @JavascriptInterface
            public String recStop() {
                return MainActivity.this.recStop();
            }

            @JavascriptInterface
            public void savePdf(final String html, final String name) {
                runOnUiThread(new Runnable() {
                    public void run() { renderPdfToDownloads(html, name); }
                });
            }
        }, "SGHNative");
    }

    // ---- v0.20.9: record in the Android shell, not in the WebView --------------------
    // The owner's phone reports NotReadableError "Could not start audio source" with the
    // permission granted, a secure origin and MediaRecorder present: the WebView's audio
    // capture path is what fails, not the permission. So the recording happens natively and
    // the page only receives the finished file.

    @JavascriptInterface
    public String recStart() {
        try {
            stopNativeRec();
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            String mode = am == null ? "no-audio-manager" : ("mode=" + am.getMode() + " mic=" + am.isMicrophoneMute());
            int focus = 0;
            if (am != null) {
                try {
                    focus = am.requestAudioFocus(null, AudioManager.STREAM_VOICE_CALL, AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE);
                } catch (Throwable t) { micNote("focus ERR " + t.getClass().getSimpleName()); }
            }
            micNote("recStart " + mode + " focus=" + focus);
            java.io.File dir = new java.io.File(getCacheDir(), "voice");
            if (!dir.exists()) dir.mkdirs();
            java.io.File f = new java.io.File(dir, "vn-" + System.currentTimeMillis() + ".m4a");
            MediaRecorder r;
            if (Build.VERSION.SDK_INT >= 31) r = new MediaRecorder(this);
            else r = new MediaRecorder();
            r.setAudioSource(MediaRecorder.AudioSource.MIC);
            r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4);
            r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC);
            r.setAudioSamplingRate(44100);
            r.setAudioEncodingBitRate(64000);
            r.setOutputFile(f.getAbsolutePath());
            try {
                r.prepare();
                r.start();
            } catch (Throwable t) {
                try { r.release(); } catch (Throwable ignored) {}
                String why = t.getClass().getSimpleName() + ": " + String.valueOf(t.getMessage());
                micNote("recStart FAIL " + why);
                return "ERR " + why;
            }
            nativeRec = r;
            nativeRecFile = f;
            micNote("recStart ok");
            return "OK";
        } catch (Throwable t) {
            micNote("recStart THROW " + t.getClass().getSimpleName() + ": " + t.getMessage());
            return "ERR " + t.getClass().getSimpleName() + ": " + t.getMessage();
        }
    }

    @JavascriptInterface
    public String recStop() {
        try {
            if (nativeRec == null || nativeRecFile == null) return "ERR nothing recording";
            try { nativeRec.stop(); } catch (Throwable t) { micNote("recStop stop " + t.getClass().getSimpleName()); }
            try { nativeRec.release(); } catch (Throwable ignored) {}
            nativeRec = null;
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am != null) { try { am.abandonAudioFocus(null); } catch (Throwable ignored) {} }
            java.io.File f = nativeRecFile;
            nativeRecFile = null;
            if (!f.exists() || f.length() == 0) {
                micNote("recStop empty file");
                return "ERR empty recording";
            }
            byte[] buf = new byte[(int) f.length()];
            FileInputStream in = new FileInputStream(f);
            int read = 0;
            while (read < buf.length) {
                int n = in.read(buf, read, buf.length - read);
                if (n <= 0) break;
                read += n;
            }
            in.close();
            String b64 = Base64.encodeToString(buf, Base64.NO_WRAP);
            micNote("recStop ok " + read + " bytes");
            return "OK:" + read + ":" + b64;
        } catch (Throwable t) {
            micNote("recStop THROW " + t.getClass().getSimpleName() + ": " + t.getMessage());
            return "ERR " + t.getClass().getSimpleName() + ": " + t.getMessage();
        }
    }

    private void stopNativeRec() {
        try { if (nativeRec != null) { nativeRec.stop(); nativeRec.release(); } } catch (Throwable ignored) {}
        nativeRec = null;
        nativeRecFile = null;
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == REQ_MIC && pendingAudio != null) {
            if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                pendingAudio.grant(pendingAudio.getResources());
                micNote("user ok, grant");
            } else {
                pendingAudio.deny();
                micNote("user denied");
            }
            pendingAudio = null;
        }
    }

    // ---- report to PDF ----------------------------------------------------

    private void renderPdfToDownloads(String html, String name) {
        final String fname = (name == null || name.trim().isEmpty()) ? "SGH-ICU-Report.pdf" : name.trim();
        final WebView wv = new WebView(this);
        wv.getSettings().setJavaScriptEnabled(false);
        wv.setWebViewClient(new WebViewClient() {
            @Override
            public void onPageFinished(WebView view, String url) {
                try {
                    writePdf(view, fname);
                } catch (Exception e) {
                    openPrintDialog(view);
                }
            }
        });
        wv.loadDataWithBaseURL(null, html, "text/html", "utf-8", null);
    }

    private void writePdf(WebView view, String fname) throws Exception {
        File dir = new File(getCacheDir(), "pdf");
        if (!dir.exists()) dir.mkdirs();
        File out = new File(dir, fname);

        // render the report straight into a single tall PDF page: the print-adapter
        // callbacks Android exposes cannot be constructed from outside its package
        int wpx = getResources().getDisplayMetrics().widthPixels;
        view.measure(View.MeasureSpec.makeMeasureSpec(wpx, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED));
        int hpx = Math.max(view.getMeasuredHeight(), 1);
        view.layout(0, 0, wpx, hpx);
        PdfDocument doc = new PdfDocument();
        PdfDocument.PageInfo info = new PdfDocument.PageInfo.Builder(wpx, hpx, 1).create();
        PdfDocument.Page page = doc.startPage(info);
        Canvas canvas = page.getCanvas();
        canvas.drawColor(android.graphics.Color.WHITE);
        view.draw(canvas);
        doc.finishPage(page);
        FileOutputStream fos = new FileOutputStream(out);
        doc.writeTo(fos);
        fos.flush();
        fos.close();
        doc.close();
        if (out.length() < 1000) throw new Exception("empty pdf");

        if (Build.VERSION.SDK_INT >= 29) {
            ContentValues cv = new ContentValues();
            cv.put(MediaStore.MediaColumns.DISPLAY_NAME, fname);
            cv.put(MediaStore.MediaColumns.MIME_TYPE, "application/pdf");
            cv.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
            if (uri == null) throw new Exception("no downloads uri");
            OutputStream os = getContentResolver().openOutputStream(uri);
            copy(out, os);
        } else {
            File dl = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
            if (!dl.exists()) dl.mkdirs();
            FileOutputStream os = new FileOutputStream(new File(dl, fname));
            copy(out, os);
        }
        Toast.makeText(this, "Saved to Downloads: " + fname, Toast.LENGTH_LONG).show();
        view.destroy();
    }

    private void copy(File from, OutputStream os) throws Exception {
        FileInputStream in = new FileInputStream(from);
        byte[] buf = new byte[8192];
        int n;
        while ((n = in.read(buf)) > 0) os.write(buf, 0, n);
        in.close();
        os.flush();
        os.close();
    }

    private void openPrintDialog(WebView view) {
        try {
            PrintManager pm = (PrintManager) getSystemService(Context.PRINT_SERVICE);
            pm.print("SGH ICU report", view.createPrintDocumentAdapter("SGH ICU report"),
                    new PrintAttributes.Builder().setMediaSize(PrintAttributes.MediaSize.ISO_A4).build());
            Toast.makeText(this, "Choose \"Save as PDF\" in the print dialog", Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, "Could not create the PDF: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }
}

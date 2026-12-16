package com.example

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.material3.Scaffold
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.viewinterop.AndroidView
import com.example.ui.theme.MyApplicationTheme
import java.io.IOException

private const val APP_HOST = "appassets.androidplatform.net"
private const val APP_ORIGIN = "https://$APP_HOST"

class MainActivity : ComponentActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.parseColor("#0B0E14")),
      navigationBarStyle = SystemBarStyle.dark(Color.parseColor("#0B0E14")),
    )
    setContent {
      MyApplicationTheme {
        AshlokChessHost(onFinishActivity = { finish() })
      }
    }
  }
}

private fun mimeTypeForPath(path: String): String {
  val lower = path.lowercase()
  return when {
    lower.endsWith(".html") -> "text/html"
    lower.endsWith(".js") || lower.endsWith(".mjs") -> "application/javascript"
    lower.endsWith(".css") -> "text/css"
    lower.endsWith(".wasm") -> "application/wasm"
    lower.endsWith(".svg") -> "image/svg+xml"
    lower.endsWith(".json") -> "application/json"
    lower.endsWith(".png") -> "image/png"
    lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
    else -> "application/octet-stream"
  }
}

private fun interceptBundledAsset(
  context: Context,
  request: WebResourceRequest?,
): WebResourceResponse? {
  val uri = request?.url ?: return null
  if (uri.scheme != "https" || uri.host != APP_HOST) return null

  var relPath = uri.path.orEmpty().trimStart('/')
  if (relPath.isEmpty()) relPath = "index.html"
  // Prevent directory traversal
  if (relPath.contains("..")) return null

  val assetPath = "www/$relPath"
  return try {
    val stream = context.assets.open(assetPath)
    val mime = mimeTypeForPath(relPath)
    val encoding =
      if (mime.startsWith("text/") || mime == "application/javascript" || mime == "application/json") {
        "UTF-8"
      } else {
        null
      }
    val headers = mutableMapOf(
      "Cache-Control" to "public, max-age=31536000",
      "Cross-Origin-Resource-Policy" to "same-origin",
    )
    try {
      context.assets.openFd(assetPath).use { fd ->
        if (fd.length >= 0) {
          headers["Content-Length"] = fd.length.toString()
        }
      }
    } catch (_: IOException) {
      // Compressed assets do not support openFd; omit Content-Length
    }
    WebResourceResponse(mime, encoding, 200, "OK", headers, stream)
  } catch (_: IOException) {
    null
  }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun AshlokChessHost(onFinishActivity: () -> Unit) {
  val context = LocalContext.current
  var webViewRef by remember { mutableStateOf<WebView?>(null) }
  var pendingFileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }

  val openPgnLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      val callback = pendingFileCallback
      pendingFileCallback = null
      if (callback != null) {
        callback.onReceiveValue(if (uri != null) arrayOf(uri) else null)
      }
    }

  DisposableEffect(context) {
    try {
      val swController = ServiceWorkerController.getInstance()
      swController.setServiceWorkerClient(
        object : ServiceWorkerClient() {
          override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
            return interceptBundledAsset(context, request)
          }
        }
      )
    } catch (_: Throwable) {
      // Fallback safely if device WebView disables ServiceWorkerController
    }
    onDispose {
      pendingFileCallback?.onReceiveValue(null)
      pendingFileCallback = null
    }
  }

  BackHandler {
    val wv = webViewRef
    if (wv == null) {
      onFinishActivity()
    } else {
      wv.evaluateJavascript(
        "(function(){return !!(window.__ashlokHandleBack && window.__ashlokHandleBack());})()"
      ) { result ->
        if (result != "true") {
          onFinishActivity()
        }
      }
    }
  }

  Scaffold(
    modifier = Modifier.fillMaxSize(),
    containerColor = androidx.compose.ui.graphics.Color(0xFF0B0E14),
    contentWindowInsets = WindowInsets.safeDrawing,
  ) { innerPadding ->
    Box(
      modifier =
        Modifier
          .fillMaxSize()
          .background(androidx.compose.ui.graphics.Color(0xFF0B0E14))
          .padding(innerPadding)
    ) {
      AndroidView(
        modifier = Modifier.fillMaxSize(),
        factory = { ctx ->
          WebView(ctx).apply {
            setBackgroundColor(Color.parseColor("#0B0E14"))
            settings.apply {
              javaScriptEnabled = true
              domStorageEnabled = true
              databaseEnabled = true
              allowFileAccess = false
              allowContentAccess = false
              cacheMode = WebSettings.LOAD_DEFAULT
              mediaPlaybackRequiresUserGesture = false
              useWideViewPort = true
              loadWithOverviewMode = true
            }
            webViewClient =
              object : WebViewClient() {
                override fun shouldInterceptRequest(
                  view: WebView?,
                  request: WebResourceRequest?,
                ): WebResourceResponse? {
                  return interceptBundledAsset(ctx, request)
                }
              }
            webChromeClient =
              object : WebChromeClient() {
                override fun onShowFileChooser(
                  webView: WebView?,
                  filePathCallback: ValueCallback<Array<Uri>>?,
                  fileChooserParams: FileChooserParams?,
                ): Boolean {
                  pendingFileCallback?.onReceiveValue(null)
                  pendingFileCallback = filePathCallback
                  openPgnLauncher.launch(arrayOf("text/*", "application/x-chess-pgn", "*/*"))
                  return true
                }
              }
            loadUrl("$APP_ORIGIN/index.html")
            webViewRef = this
          }
        },
        update = { wv -> webViewRef = wv },
      )
    }
  }
}

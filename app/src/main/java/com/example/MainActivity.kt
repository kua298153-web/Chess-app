package com.example

import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.ApplicationInfo
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.ServiceWorkerController
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.example.ui.theme.MyApplicationTheme
import java.io.ByteArrayInputStream
import java.io.IOException
import kotlinx.coroutines.delay

private const val TAG = "AshlokChessWebView"
private const val APP_HOST = "appassets.androidplatform.net"
private const val APP_ORIGIN = "https://$APP_HOST"
private const val APP_ENTRY_URL = "$APP_ORIGIN/index.html"
private const val STARTUP_TIMEOUT_MS = 12_000L

private data class StartupDiagnosticError(
  val title: String,
  val message: String,
  val details: String,
)

private class AshlokJsBridge(
  private val mainHandler: Handler,
  private val onAppReady: () -> Unit,
  private val onFatalJsError: (String, String) -> Unit,
  private val onDiagnosticEvent: (String) -> Unit,
) {
  @JavascriptInterface
  fun notifyReady() {
    Log.i(TAG, "JS bridge reported window.__ASHLOK_APP_READY__ = true")
    mainHandler.post { onAppReady() }
  }

  @JavascriptInterface
  fun notifyFatalError(message: String, details: String) {
    Log.e(TAG, "JS bridge reported fatal startup error: $message\n$details")
    mainHandler.post { onFatalJsError(message, details) }
  }

  @JavascriptInterface
  fun logEvent(message: String) {
    Log.d(TAG, "JS lifecycle: $message")
    mainHandler.post { onDiagnosticEvent(message) }
  }
}

class MainActivity : ComponentActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    Log.i(TAG, "MainActivity onCreate")

    val isDebuggable = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0
    if (isDebuggable) {
      WebView.setWebContentsDebuggingEnabled(true)
      Log.i(TAG, "WebView remote debugging enabled (debug build)")
    }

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
    lower.endsWith(".webp") -> "image/webp"
    else -> {
      Log.w(TAG, "Unexpected asset extension for MIME lookup: $path")
      "application/octet-stream"
    }
  }
}

private fun isTextMime(mime: String): Boolean {
  return mime.startsWith("text/") ||
    mime == "application/javascript" ||
    mime == "application/json" ||
    mime == "image/svg+xml"
}

private fun syntheticNotFoundResponse(relPath: String): WebResourceResponse {
  val body = "Asset not bundled: $relPath".toByteArray(Charsets.UTF_8)
  return WebResourceResponse(
    "text/plain",
    "UTF-8",
    404,
    "Not Found",
    mapOf(
      "Cache-Control" to "no-store",
      "Access-Control-Allow-Origin" to APP_ORIGIN,
    ),
    ByteArrayInputStream(body),
  )
}

/**
 * Serves all appassets.androidplatform.net requests directly from APK assets/www/.
 * Unlike returning null on missing local files (which triggers external network DNS lookups),
 * any missing local path logs an error and returns a deterministic 404 WebResourceResponse.
 */
private fun interceptBundledAsset(
  context: Context,
  request: WebResourceRequest?,
  source: String,
  onMissingCriticalAsset: (String) -> Unit,
): WebResourceResponse? {
  val uri = request?.url ?: return null
  if (uri.scheme != "https" || uri.host != APP_HOST) {
    Log.w(TAG, "[$source] Ignoring non-app request URL: $uri")
    return null
  }

  var relPath = uri.path.orEmpty().trimStart('/')
  if (relPath.isEmpty()) relPath = "index.html"
  if (relPath.contains("..")) {
    Log.e(TAG, "[$source] Blocked directory traversal asset request: $relPath")
    return syntheticNotFoundResponse(relPath)
  }

  val assetPath = "www/$relPath"
  return try {
    val stream = context.assets.open(assetPath)
    val mime = mimeTypeForPath(relPath)
    val encoding = if (isTextMime(mime)) "UTF-8" else null
    val isMutableEntry = relPath == "index.html" || relPath == "sw.js"
    val cacheControl =
      if (isMutableEntry) "no-cache, no-store, must-revalidate" else "public, max-age=31536000"

    val headers = mutableMapOf(
      "Cache-Control" to cacheControl,
      "Cross-Origin-Resource-Policy" to "same-origin",
      "Access-Control-Allow-Origin" to APP_ORIGIN,
      "Access-Control-Allow-Methods" to "GET, HEAD, OPTIONS",
      "Vary" to "Origin",
      "X-Content-Type-Options" to "nosniff",
    )
    try {
      context.assets.openFd(assetPath).use { fd ->
        if (fd.length >= 0) {
          headers["Content-Length"] = fd.length.toString()
        }
      }
    } catch (_: IOException) {
      // Compressed APK assets do not support openFd; omit Content-Length
    }

    Log.d(TAG, "[$source] Served $assetPath ($mime)")
    WebResourceResponse(mime, encoding, 200, "OK", headers, stream)
  } catch (e: IOException) {
    Log.e(TAG, "[$source] Missing bundled APK asset: $assetPath (url=$uri)", e)
    val isCritical =
      relPath == "index.html" ||
        relPath.endsWith(".js") ||
        relPath.endsWith(".css") ||
        relPath.endsWith(".mjs")
    if (isCritical && relPath != "favicon.ico") {
      onMissingCriticalAsset("Missing bundled asset: $assetPath (${e.message ?: "IOException"})")
    }
    syntheticNotFoundResponse(relPath)
  }
}

private fun installServiceWorkerInterceptor(
  context: Context,
  onMissingCriticalAsset: (String) -> Unit,
) {
  try {
    val swController = ServiceWorkerController.getInstance()
    swController.setServiceWorkerClient(
      object : ServiceWorkerClient() {
        override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? {
          return interceptBundledAsset(context, request, "ServiceWorker", onMissingCriticalAsset)
        }
      }
    )
    Log.i(TAG, "ServiceWorkerController interceptor installed")
  } catch (t: Throwable) {
    Log.w(TAG, "ServiceWorkerController unavailable on this WebView: ${t.message}")
  }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun AshlokChessHost(onFinishActivity: () -> Unit) {
  val context = LocalContext.current
  val mainHandler = remember { Handler(Looper.getMainLooper()) }

  var webViewRef by remember { mutableStateOf<WebView?>(null) }
  var pendingFileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
  var webViewGeneration by remember { mutableIntStateOf(0) }
  var isAppReady by remember { mutableStateOf(false) }
  var startupError by remember { mutableStateOf<StartupDiagnosticError?>(null) }
  val diagnosticLogs = remember { mutableStateListOf<String>() }

  fun appendLog(entry: String) {
    if (diagnosticLogs.size >= 25) {
      diagnosticLogs.removeAt(0)
    }
    diagnosticLogs.add(entry)
  }

  fun retryLaunch() {
    Log.i(TAG, "Retrying Ashlok Chess WebView launch (generation ${webViewGeneration + 1})")
    startupError = null
    isAppReady = false
    diagnosticLogs.clear()
    webViewRef = null
    webViewGeneration += 1
  }

  val openPgnLauncher =
    rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
      val callback = pendingFileCallback
      pendingFileCallback = null
      if (callback != null) {
        callback.onReceiveValue(if (uri != null) arrayOf(uri) else null)
      }
    }

  DisposableEffect(context) {
    onDispose {
      pendingFileCallback?.onReceiveValue(null)
      pendingFileCallback = null
    }
  }

  // Startup readiness watchdog: never leave user on a silent blank WebView if JS never reports ready
  LaunchedEffect(webViewGeneration, isAppReady, startupError) {
    if (isAppReady || startupError != null) return@LaunchedEffect
    delay(STARTUP_TIMEOUT_MS)
    if (!isAppReady && startupError == null) {
      val wv = webViewRef
      if (wv == null) {
        startupError = StartupDiagnosticError(
          title = "WebView Initialization Timed Out",
          message = "The embedded chess WebView did not attach within ${STARTUP_TIMEOUT_MS / 1000}s.",
          details = diagnosticLogs.joinToString("\n").ifEmpty { "No WebView reference created." },
        )
      } else {
        wv.evaluateJavascript(
          "(function(){return JSON.stringify({ready:!!window.__ASHLOK_APP_READY__,state:window.__ASHLOK_BOOT_STATE__||null,hasApp:!!document.querySelector('#app'),children:document.querySelector('#app')?document.querySelector('#app').children.length:0,url:location.href});})()"
        ) { raw ->
          Log.w(TAG, "Watchdog inspected WebView state: $raw")
          val confirmedReady = raw?.contains("\"ready\":true") == true
          if (confirmedReady) {
            isAppReady = true
          } else if (startupError == null) {
            startupError = StartupDiagnosticError(
              title = "Chess Interface Did Not Finish Loading",
              message = "The web bundle did not signal readiness within ${STARTUP_TIMEOUT_MS / 1000} seconds.",
              details = buildString {
                appendLine("DOM State: ${raw ?: "unavailable"}")
                if (diagnosticLogs.isNotEmpty()) {
                  appendLine("\nRecent Logs:")
                  appendLine(diagnosticLogs.joinToString("\n"))
                }
              },
            )
          }
        }
      }
    }
  }

  BackHandler {
    if (startupError != null) {
      onFinishActivity()
      return@BackHandler
    }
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
      key(webViewGeneration) {
        AndroidView(
          modifier = Modifier.fillMaxSize().testTag("ashlok_webview"),
          factory = { ctx ->
            Log.i(TAG, "Creating WebView (generation=$webViewGeneration)")
            installServiceWorkerInterceptor(ctx) { missingMsg ->
              mainHandler.post {
                appendLog(missingMsg)
                if (!isAppReady && startupError == null) {
                  startupError = StartupDiagnosticError(
                    title = "Bundled Asset Missing",
                    message = missingMsg,
                    details = diagnosticLogs.joinToString("\n"),
                  )
                }
              }
            }

            val jsBridge =
              AshlokJsBridge(
                mainHandler = mainHandler,
                onAppReady = { isAppReady = true },
                onFatalJsError = { msg, details ->
                  appendLog("FATAL JS: $msg")
                  if (!isAppReady && startupError == null) {
                    startupError = StartupDiagnosticError(
                      title = "Startup Script Error",
                      message = msg,
                      details = details.ifEmpty { diagnosticLogs.joinToString("\n") },
                    )
                  }
                },
                onDiagnosticEvent = { event -> appendLog(event) },
              )

            WebView(ctx).apply {
              layoutParams =
                ViewGroup.LayoutParams(
                  ViewGroup.LayoutParams.MATCH_PARENT,
                  ViewGroup.LayoutParams.MATCH_PARENT,
                )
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

              addJavascriptInterface(jsBridge, "AshlokAndroidBridge")

              webViewClient =
                object : WebViewClient() {
                  override fun shouldInterceptRequest(
                    view: WebView?,
                    request: WebResourceRequest?,
                  ): WebResourceResponse? {
                    return interceptBundledAsset(ctx, request, "WebViewClient") { missingMsg ->
                      mainHandler.post {
                        appendLog(missingMsg)
                        if (!isAppReady && startupError == null) {
                          startupError = StartupDiagnosticError(
                            title = "Bundled Asset Missing",
                            message = missingMsg,
                            details = diagnosticLogs.joinToString("\n"),
                          )
                        }
                      }
                    }
                  }

                  override fun onPageStarted(view: WebView?, url: String?, favicon: Bitmap?) {
                    super.onPageStarted(view, url, favicon)
                    Log.i(TAG, "onPageStarted: $url")
                    appendLog("onPageStarted: $url")
                  }

                  override fun onPageFinished(view: WebView?, url: String?) {
                    super.onPageFinished(view, url)
                    Log.i(TAG, "onPageFinished: $url")
                    appendLog("onPageFinished: $url")
                    view?.evaluateJavascript(
                      "(function(){return !!window.__ASHLOK_APP_READY__;})()"
                    ) { result ->
                      Log.d(TAG, "Post-load ready check: $result")
                      if (result == "true") {
                        isAppReady = true
                      }
                    }
                  }

                  override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?,
                  ) {
                    super.onReceivedError(view, request, error)
                    val urlStr = request?.url?.toString() ?: "unknown"
                    val code = error?.errorCode ?: -1
                    val desc = error?.description?.toString() ?: "Unknown WebView error"
                    val isMain = request?.isForMainFrame == true
                    val logLine = "onReceivedError(main=$isMain, code=$code): $desc [$urlStr]"
                    Log.e(TAG, logLine)
                    appendLog(logLine)

                    if (isMain || urlStr.contains("/assets/") || urlStr.endsWith("/index.html")) {
                      if (startupError == null) {
                        startupError = StartupDiagnosticError(
                          title = "Failed to Load Chess Interface",
                          message = "$desc (code $code)",
                          details = "URL: $urlStr\n\n${diagnosticLogs.joinToString("\n")}",
                        )
                      }
                    }
                  }

                  override fun onReceivedHttpError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    errorResponse: WebResourceResponse?,
                  ) {
                    super.onReceivedHttpError(view, request, errorResponse)
                    val urlStr = request?.url?.toString() ?: "unknown"
                    val status = errorResponse?.statusCode ?: 0
                    val reason = errorResponse?.reasonPhrase ?: ""
                    val isMain = request?.isForMainFrame == true
                    val logLine = "onReceivedHttpError(main=$isMain, status=$status $reason): $urlStr"
                    Log.e(TAG, logLine)
                    appendLog(logLine)

                    val isCoreBundle =
                      isMain ||
                        urlStr.endsWith("/index.html") ||
                        urlStr.contains("/assets/")
                    if (isCoreBundle && status >= 400 && startupError == null) {
                      startupError = StartupDiagnosticError(
                        title = "Asset HTTP Error ($status)",
                        message = "Failed to serve $urlStr ($status $reason)",
                        details = diagnosticLogs.joinToString("\n"),
                      )
                    }
                  }

                  override fun onRenderProcessGone(
                    view: WebView?,
                    detail: RenderProcessGoneDetail?,
                  ): Boolean {
                    val didCrash = detail?.didCrash() == true
                    val priority = detail?.rendererPriorityAtExit() ?: -1
                    val logLine = "onRenderProcessGone(didCrash=$didCrash, priority=$priority)"
                    Log.e(TAG, logLine)
                    appendLog(logLine)
                    isAppReady = false
                    webViewRef = null
                    startupError = StartupDiagnosticError(
                      title = "WebView Renderer Terminated",
                      message = if (didCrash) {
                        "The Android WebView renderer process crashed."
                      } else {
                        "The system terminated the WebView renderer (low memory or priority)."
                      },
                      details = "$logLine\n\n${diagnosticLogs.joinToString("\n")}",
                    )
                    return true
                  }
                }

              webChromeClient =
                object : WebChromeClient() {
                  override fun onConsoleMessage(consoleMessage: ConsoleMessage?): Boolean {
                    if (consoleMessage == null) return false
                    val src = consoleMessage.sourceId().ifEmpty { "unknown" }
                    val line = consoleMessage.lineNumber()
                    val msg = consoleMessage.message()
                    val formatted = "[${consoleMessage.messageLevel()}] $msg ($src:$line)"
                    when (consoleMessage.messageLevel()) {
                      ConsoleMessage.MessageLevel.ERROR -> {
                        Log.e(TAG, formatted)
                        appendLog(formatted)
                      }
                      ConsoleMessage.MessageLevel.WARNING -> {
                        Log.w(TAG, formatted)
                        appendLog(formatted)
                      }
                      else -> Log.d(TAG, formatted)
                    }
                    return super.onConsoleMessage(consoleMessage)
                  }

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

              Log.i(TAG, "Loading entry URL: $APP_ENTRY_URL")
              appendLog("loadUrl($APP_ENTRY_URL)")
              loadUrl(APP_ENTRY_URL)
              webViewRef = this
            }
          },
          update = { wv -> webViewRef = wv },
          onRelease = { wv ->
            Log.i(TAG, "Releasing WebView instance")
            wv.stopLoading()
            wv.destroy()
          },
        )
      }

      if (!isAppReady && startupError == null) {
        Box(
          modifier =
            Modifier
              .fillMaxSize()
              .background(androidx.compose.ui.graphics.Color(0xFF0B0E14))
              .testTag("startup_loading_overlay"),
          contentAlignment = Alignment.Center,
        ) {
          Column(horizontalAlignment = Alignment.CenterHorizontally) {
            CircularProgressIndicator(
              color = MaterialTheme.colorScheme.primary,
            )
            Spacer(modifier = Modifier.height(16.dp))
            Text(
              text = "ASHLOK CHESS",
              color = MaterialTheme.colorScheme.onBackground,
              fontSize = 16.sp,
              fontWeight = FontWeight.ExtraBold,
              letterSpacing = 1.5.sp,
            )
            Spacer(modifier = Modifier.height(6.dp))
            Text(
              text = "Loading chess interface…",
              color = MaterialTheme.colorScheme.onSurfaceVariant,
              fontSize = 13.sp,
            )
          }
        }
      }

      startupError?.let { err ->
        Box(
          modifier =
            Modifier
              .fillMaxSize()
              .background(androidx.compose.ui.graphics.Color(0xFF0B0E14))
              .padding(20.dp)
              .testTag("startup_error_overlay"),
          contentAlignment = Alignment.Center,
        ) {
          Card(
            modifier = Modifier.fillMaxWidth().widthIn(max = 520.dp),
            colors = CardDefaults.cardColors(
              containerColor = androidx.compose.ui.graphics.Color(0xFF141923),
            ),
            shape = RoundedCornerShape(14.dp),
          ) {
            Column(
              modifier = Modifier.padding(20.dp).verticalScroll(rememberScrollState()),
              verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
              Text(
                text = err.title,
                color = androidx.compose.ui.graphics.Color(0xFFFCA5A5),
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold,
              )
              Text(
                text = err.message,
                color = MaterialTheme.colorScheme.onSurface,
                fontSize = 14.sp,
              )
              if (err.details.isNotBlank()) {
                Text(
                  text = err.details,
                  color = MaterialTheme.colorScheme.onSurfaceVariant,
                  fontSize = 11.sp,
                  fontFamily = FontFamily.Monospace,
                )
              }
              Spacer(modifier = Modifier.height(4.dp))
              Button(
                onClick = { retryLaunch() },
                modifier = Modifier.fillMaxWidth().height(48.dp).testTag("retry_launch_button"),
                colors = ButtonDefaults.buttonColors(
                  containerColor = MaterialTheme.colorScheme.primary,
                  contentColor = MaterialTheme.colorScheme.onPrimary,
                ),
              ) {
                Text("Retry Launch", fontWeight = FontWeight.Bold)
              }
            }
          }
        }
      }
    }
  }
}

package com.example

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [36])
class ExampleRobolectricTest {

  @Test
  fun `app name and bundled Stockfish 19 WASM assets exist`() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val appName = context.getString(R.string.app_name)
    assertEquals("Ashlok Chess", appName)

    val rootAssets = context.assets.list("www")?.toList().orEmpty()
    assertTrue("Expected www/index.html in APK assets", rootAssets.contains("index.html"))
    assertTrue("Expected www/sw.js in APK assets", rootAssets.contains("sw.js"))

    val engineAssets = context.assets.list("www/engine")?.toList().orEmpty()
    assertTrue(
      "Expected stockfish-19-single.js in APK assets",
      engineAssets.contains("stockfish-19-single.js"),
    )
    assertTrue(
      "Expected stockfish-19-single.wasm in APK assets",
      engineAssets.contains("stockfish-19-single.wasm"),
    )
  }
}

package com.klaragraff.lantern

import android.content.Intent
import android.net.Uri
import androidx.appcompat.app.AppCompatActivity
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.mockito.ArgumentMatchers.any
import org.mockito.Mockito.after
import org.mockito.Mockito.mock
import org.mockito.Mockito.timeout
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`

/** Tauri creates one plugin per process, with the first activity, and Rust registers once. */
class BookIntakePluginTest {
  @get:Rule val cache = TemporaryFolder()

  /** The queue is the process's: leave no earlier test's plugin listening. */
  @After fun detach() = BookIntakeIntents.listen {}

  private val activity = mock(AppCompatActivity::class.java)
  private val channel = mock(Channel::class.java)
  private val invoke = mock(Invoke::class.java)

  private fun plugin(): BookIntakePlugin {
    `when`(activity.cacheDir).thenReturn(cache.root)
    `when`(activity.packageName).thenReturn("com.klaragraff.lantern")
    `when`(invoke.parseArgs(OpenHandlerArgs::class.java))
      .thenReturn(OpenHandlerArgs().apply { handler = channel })
    return BookIntakePlugin(activity)
  }

  private fun openIntent(): Intent {
    val uri = mock(Uri::class.java)
    `when`(uri.scheme).thenReturn("content")
    `when`(uri.authority).thenReturn("media")
    return mock(Intent::class.java).apply {
      `when`(action).thenReturn(Intent.ACTION_VIEW)
      `when`(data).thenReturn(uri)
    }
  }

  private fun verifyDeliveredOnce() {
    verify(channel, timeout(5000)).send(any(JSObject::class.java) ?: JSObject())
    // Once: no second copy follows from another delivery thread.
    verify(channel, after(500).times(1)).send(any(JSObject::class.java) ?: JSObject())
  }

  @Test fun bookOpenedBeforeRustListensIsDeliveredOnceItDoes() {
    val plugin = plugin()
    plugin.onNewIntent(openIntent())
    plugin.setOpenHandler(invoke)
    verifyDeliveredOnce()
  }

  @Test fun activityRecreatedBeforeRustListensLosesNoBook() {
    val plugin = plugin()
    BookIntakeIntents.offer(openIntent())
    `when`(activity.isDestroyed).thenReturn(true)
    plugin.onDestroy(activity)
    plugin.setOpenHandler(invoke)
    verify(invoke).resolve()
    verifyDeliveredOnce()
  }

  @Test fun bookOfferedByARecreatedActivityIsDelivered() {
    val plugin = plugin()
    plugin.setOpenHandler(invoke)
    `when`(activity.isDestroyed).thenReturn(true)
    plugin.onDestroy(activity)
    BookIntakeIntents.offer(openIntent())
    verifyDeliveredOnce()
  }
}

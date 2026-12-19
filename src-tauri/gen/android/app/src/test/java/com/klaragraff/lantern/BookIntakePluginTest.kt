package com.klaragraff.lantern

import android.content.Intent
import androidx.appcompat.app.AppCompatActivity
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import org.mockito.Mockito.mock
import org.mockito.Mockito.never
import org.mockito.Mockito.verify
import org.mockito.Mockito.`when`

class BookIntakePluginTest {
  @get:Rule val cache = TemporaryFolder()

  private fun register(activity: AppCompatActivity): BookIntakePlugin {
    `when`(activity.cacheDir).thenReturn(cache.root)
    val args = OpenHandlerArgs().apply { handler = mock(Channel::class.java) }
    val invoke = mock(Invoke::class.java)
    `when`(invoke.parseArgs(OpenHandlerArgs::class.java)).thenReturn(args)
    return BookIntakePlugin(activity).apply { setOpenHandler(invoke) }
  }

  private fun openIntent() = mock(Intent::class.java).apply {
    `when`(action).thenReturn(Intent.ACTION_VIEW)
  }

  @Test fun destroyedActivityLeavesNextOpenQueuedUntilReplacementRegisters() {
    val old = mock(AppCompatActivity::class.java)
    register(old).onDestroy(old)
    val intent = openIntent()
    BookIntakeIntents.offer(intent)
    verify(intent, never()).data
    val next = mock(AppCompatActivity::class.java)
    register(next).onDestroy(next)
    verify(intent).data
  }

  @Test fun lateDestructionCannotRemoveReplacementListener() {
    val old = mock(AppCompatActivity::class.java)
    val previous = register(old)
    val next = mock(AppCompatActivity::class.java)
    val current = register(next)
    previous.onDestroy(old)
    current.onDestroy(old)
    val intent = openIntent()
    BookIntakeIntents.offer(intent)
    current.onDestroy(next)
    verify(intent).data
  }

  @Test fun lateStartupCommandCannotReattachDestroyedActivity() {
    val old = mock(AppCompatActivity::class.java)
    `when`(old.isDestroyed).thenReturn(true)
    register(old)
    val intent = openIntent()
    BookIntakeIntents.offer(intent)
    verify(intent, never()).data
    val next = mock(AppCompatActivity::class.java)
    register(next).onDestroy(next)
    verify(intent).data
  }
}

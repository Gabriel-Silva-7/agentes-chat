package chat.agentes.pushfaces

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.KeyEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowManager
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.view.WindowCompat

private val Context.night: Boolean
  get() = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES

/** The page goes under the system's bars, whose marks are drawn to be read on it. */
internal fun Activity.edgeToEdge() {
  WindowCompat.enableEdgeToEdge(window)
  WindowCompat.getInsetsController(window, window.decorView).apply {
    isAppearanceLightStatusBars = !night
    isAppearanceLightNavigationBars = !night
  }
}

/**
 * A call ringing over the lock screen (ADR 0298, "An Android phone rings by itself"): who calls, Decline and Answer,
 * in Android's own views, since the app's code takes seconds to start on a phone where it was closed. The system's
 * notification makes the sound; a volume key stops it. Gone with the ring. Its words are the system's for a call.
 *
 * The notification's Answer comes here too: from Android 12 only an activity may open the app from a notification.
 */
class RingActivity : Activity() {
  private val handler = Handler(Looper.getMainLooper())
  private var data: Map<String, String> = emptyMap()
  private val hear: (String) -> Unit = { id -> if (id == CallRings.idOf(data)) runOnUiThread { over() } }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    // From Android 8.1 the manifest says both.
    @Suppress("DEPRECATION")
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O_MR1) {
      window.addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED or WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON)
    }
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    edgeToEdge()
    CallRings.ended.add(hear)
    take(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    setIntent(intent)
    take(intent)
  }

  override fun onResume() {
    super.onResume()
    CallRings.cover(this, true)
  }

  override fun onPause() {
    CallRings.cover(this, false)
    super.onPause()
  }

  override fun onDestroy() {
    handler.removeCallbacksAndMessages(null)
    CallRings.ended.remove(hear)
    super.onDestroy()
  }

  override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
    if (keyCode !in VOLUME_KEYS) return super.onKeyDown(keyCode, event)
    // From Android 11 the key has silenced it by now.
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) CallRings.silence(this)
    return true
  }

  /** This ring ended: another call that rings too comes in its place. */
  private fun over() {
    val next = CallRings.next(this) ?: return finishAndRemoveTask()
    take(Intent().putExtras(CallRings.bundleOf(next)))
  }

  private fun take(intent: Intent) {
    data = CallRings.dataOf(intent.extras)
    val id = CallRings.idOf(data)
    val left = if (id == null) 0L else CallRings.left(this, id)
    if (left <= 0) return finishAndRemoveTask()
    handler.removeCallbacksAndMessages(null)
    handler.postDelayed(::over, left)
    if (intent.action == ANSWER) CallRings.answer(this, data)
    if (!isFinishing) draw()
  }

  private fun draw() {
    val from = CallRings.callerOf(data)
    // The app's own colors (packages/tokens).
    val ground = if (night) 0xFF000000.toInt() else 0xFFFFFFFF.toInt()
    val ink = if (night) 0xFFF1F1F3.toInt() else 0xFF0D0D0F.toInt()
    val muted = if (night) 0xFF9D9DA4.toInt() else 0xFF64646B.toInt()
    val danger = if (night) 0xFFF08A80.toInt() else 0xFFB42A20.toInt()
    val incoming = getString(androidx.core.R.string.call_notification_incoming_text)
    title = "${from.name}, $incoming"

    val who = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER
      val face = ImageView(context).apply {
        setImageBitmap(Faces.kept(context, from))
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
      addView(face, LinearLayout.LayoutParams(dp(120), dp(120)).apply { bottomMargin = dp(24) })
      addView(words(from.name, 28f, ink, lines = 2).apply { typeface = Typeface.create(typeface, Typeface.BOLD) })
      addView(words(incoming, 16f, muted, lines = 2).apply { setPadding(0, dp(8), 0, 0) })
      from.workspace?.let { addView(words(it, 16f, muted, lines = 2).apply { setPadding(0, dp(4), 0, 0) }) }
    }
    val buttons = LinearLayout(this).apply {
      val decline = getString(androidx.core.R.string.call_notification_decline_action)
      val answer = getString(androidx.core.R.string.call_notification_answer_action)
      val refuse = button(decline, androidx.core.R.drawable.ic_call_decline, danger, ground, ink) {
        CallRings.decline(context, data)
      }
      val accept = button(answer, androidx.core.R.drawable.ic_call_answer, ink, ground, ink) {
        CallRings.answer(this@RingActivity, data)
      }
      for (half in listOf(refuse, accept)) {
        addView(half, LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f))
      }
    }
    val page = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setBackgroundColor(ground)
      addView(who, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f))
      addView(buttons, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT))
      setOnApplyWindowInsetsListener { view, insets ->
        val bars = barsOf(insets)
        view.setPadding(dp(24), bars.first + dp(24), dp(24), bars.second + dp(48))
        insets
      }
    }
    setContentView(page)
  }

  /** The room the status bar and the navigation bar take, top and bottom. */
  @Suppress("DEPRECATION")
  private fun barsOf(insets: WindowInsets): Pair<Int, Int> {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return insets.systemWindowInsetTop to insets.systemWindowInsetBottom
    val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
    return bars.top to bars.bottom
  }

  private fun words(text: String, size: Float, color: Int, lines: Int) =
    TextView(this).apply {
      this.text = text
      setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
      setTextColor(color)
      gravity = Gravity.CENTER
      maxLines = lines
      ellipsize = TextUtils.TruncateAt.END
    }

  private fun button(label: String, icon: Int, fill: Int, mark: Int, ink: Int, press: () -> Unit) =
    LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      gravity = Gravity.CENTER_HORIZONTAL
      val round = ImageButton(context).apply {
        contentDescription = label
        setImageResource(icon)
        imageTintList = ColorStateList.valueOf(mark)
        scaleType = ImageView.ScaleType.FIT_CENTER
        setPadding(dp(20), dp(20), dp(20), dp(20))
        val circle = GradientDrawable().apply {
          shape = GradientDrawable.OVAL
          setColor(fill)
        }
        background = RippleDrawable(ColorStateList.valueOf(mark and 0x00FFFFFF or 0x33000000), circle, null)
        setOnClickListener { press() }
      }
      addView(round, LinearLayout.LayoutParams(dp(72), dp(72)))
      val name = words(label, 14f, ink, lines = 2).apply {
        setPadding(0, dp(8), 0, 0)
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
      }
      addView(name)
    }

  private fun dp(n: Int) = Math.round(n * resources.displayMetrics.density)

  companion object {
    const val SHOW = "chat.agentes.pushfaces.RING"
    const val ANSWER = "chat.agentes.pushfaces.ANSWER"
    private val VOLUME_KEYS =
      setOf(KeyEvent.KEYCODE_VOLUME_UP, KeyEvent.KEYCODE_VOLUME_DOWN, KeyEvent.KEYCODE_VOLUME_MUTE)

    internal fun pending(context: Context, id: String, data: Map<String, String>, action: String): PendingIntent =
      PendingIntent.getActivity(
        context,
        0,
        Intent(context, RingActivity::class.java).setAction(action).setData(CallRings.uriOf(id))
          .putExtras(CallRings.bundleOf(data)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
      )
  }
}

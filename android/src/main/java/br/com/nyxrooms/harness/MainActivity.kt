package br.com.nyxrooms.harness

import android.app.*
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Color
import android.net.Uri
import android.os.*
import android.text.InputType
import android.text.method.PasswordTransformationMethod
import android.util.LruCache
import android.view.*
import android.view.inputmethod.EditorInfo
import android.webkit.CookieManager
import android.webkit.WebView
import android.widget.*
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.*
import java.util.concurrent.Executors

private const val TAB_CHAT = 0
private const val TAB_PROJECTS = 1
private const val TAB_TASKS = 2
private const val TAB_OVERVIEW = 3
private val TOOL_TYPES = setOf("commandExecution", "fileChange", "webSearch", "mcpToolCall", "collabToolCall", "subAgentActivity", "plan")

private const val PICK_IMAGES = 41
private const val PICK_FILES = 42
private const val ASK_MIC = 43
private const val ASK_MIC_LIVE = 46
private const val ASK_MIC_CONVERSATION = 163
private const val ASK_NOTIFY = 44
private const val DICTATE_PHONE = 44

private data class Attachment(val name: String, val mime: String, val data: String, val image: Boolean, val size: Long)

class MainActivity : Activity() {
    private val worker = Executors.newFixedThreadPool(3)
    private val clock = Handler(Looper.getMainLooper())
    private val images = object : LruCache<String, Bitmap>(24 * 1024 * 1024) { override fun sizeOf(key: String, value: Bitmap) = value.byteCount }
    private lateinit var ui: Kit
    private lateinit var md: Markdown
    private lateinit var api: HarnessApi
    private val prefs by lazy { getSharedPreferences("app", MODE_PRIVATE) }

    private var epoch = 0
    private var tab = -1
    private lateinit var content: FrameLayout
    private lateinit var tabBar: LinearLayout
    private var failedTasks = 0

    // Conversation state
    private var threadId = ""
    private var threadTitle = ""
    private var threadCwd = ""
    private var newCwd = ""
    private var newDraftId = java.util.UUID.randomUUID().toString()
    private var dictationThread = ""
    private var dictationDraft = ""
    private var accountId = "codex"
    private var activeAccountReadPending = false
    private var otherActiveAccounts = emptyList<String>()
    private lateinit var parallelAccountText: TextView
    private var model = ""
    private var effort = ""
    private var next = ""
    private var older = listOf<JSONObject>()
    private var latest = listOf<JSONObject>()
    private var queue = listOf<JSONObject>()
    private var rendered = ""
    private var historyPending = false
    private var pollCount = 0
    private val expanded = mutableSetOf<String>()
    private val collapsed = mutableSetOf<String>()
    private var accounts = listOf<JSONObject>()
    private var projects = listOf<JSONObject>()
    private var rotation = JSONObject()
    private lateinit var history: LinearLayout
    private lateinit var scroll: ScrollView
    private lateinit var composer: EditText
    private lateinit var liveText: TextView
    private lateinit var liveDot: View
    private lateinit var stopButton: TextView
    private lateinit var queueBox: LinearLayout
    private lateinit var approvalBox: LinearLayout
    private lateinit var contextBox: LinearLayout
    private var contextSnapshot: JSONObject? = null
    private var accessMode = ""
    private var contextPending = false
    private var approvalsPending = false
    private lateinit var settingsChip: TextView
    private lateinit var steerButton: TextView
    private lateinit var composerHint: TextView
    private lateinit var composerRow: LinearLayout
    private lateinit var recordingBar: LinearLayout
    private lateinit var recordingLevel: TextView
    private lateinit var recordingTime: TextView
    private lateinit var attachmentStrip: LinearLayout
    private val attachments = mutableListOf<Attachment>()
    private var transcribingThread: String? = null
    private var sendingMessage = false
    private val voice by lazy { VoiceRecorder(this) }
    private val updater by lazy { Updater(this) { runOnUiThread { ui.toast(it) } } }
    private val meter = object : Runnable {
        override fun run() {
            if (!voice.recording || !::recordingLevel.isInitialized) return
            val level = voice.level()
            val bars = (1..24).joinToString("") { i -> if (i <= (level * 24 * 1.6f).toInt().coerceAtLeast(1)) "▮" else "▯" }
            recordingLevel.text = bars
            val elapsed = System.currentTimeMillis() - voice.startedAt
            recordingTime.text = "%d:%02d".format(elapsed / 60000, (elapsed / 1000) % 60)
            if (elapsed >= 180_000) finishRecording(send = prefs.getBoolean("voiceAutoSend", false)) else clock.postDelayed(this, 120)
        }
    }

    // Lists
    private var archived = false
    private var query = ""
    private var taskFilter = 0

    private val poll = object : Runnable {
        override fun run() {
            when (tab) {
                TAB_CHAT -> if (threadId.isNotEmpty()) { readHistory(silent = true); pollCount++; if (isLocal() || running() || queue.isNotEmpty() || pollCount % 4 == 0) readQueue(); if (pollCount % 4 == 0) readContext(); if (!isLocal() && running() && pollCount % 2 == 0) readApprovals() }
                TAB_TASKS -> if (pollCount++ % 3 == 0) tasksTab(refreshOnly = true)
            }
            if (tab == TAB_CHAT && pollCount % 4 == 0) readOtherActiveAccounts()
            if (tab >= 0) maybeCheckUpdate()
            // Faster while a reply is being produced or a message is in flight; relaxed otherwise.
            val active = tab == TAB_CHAT && (running() || pendingBubble != null || sendingMessage)
            // With the live stream connected, polling is only a safety net.
            clock.postDelayed(this, when { liveConnected -> if (active) 5000L else 15000L; active -> 1000L; else -> 2500L })
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = C.BG
        window.navigationBarColor = C.BG
        ui = Kit(this)
        api = HarnessApi(this)
        md = Markdown(ui, ::openLink, ::loadImage, ::showImage, ::showPreview)
        accountId = prefs.getString("accountId", "codex") ?: "codex"
        model = prefs.getString("model", "") ?: ""
        effort = prefs.getString("effort", "") ?: ""
        threadId = prefs.getString("threadId", "") ?: ""
        threadTitle = prefs.getString("threadTitle", "") ?: ""
        if (threadId.isNotEmpty()) restoreThreadSelection(threadId)
        setContentView(ui.column().apply {
            setBackgroundColor(C.BG); gravity = Gravity.CENTER
            addView(ui.text("Conectando ao Nyxrooms…", 15f, C.TX2))
        })
        if (api.biometricLocked()) biometricLockScreen() else connectSession()

    }

    override fun onStart() {
        super.onStart()
        clock.post(poll)
        if (api.cookieHeader().isNotEmpty()) startLive()
        maybeCheckUpdate()
    }
    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        val active = tab == TAB_CHAT && ::scroll.isInitialized && ::history.isInitialized
        val oldY = if (active) scroll.scrollY else 0
        val wasBottom = active && history.height - (oldY + scroll.height) < dp(120)
        val anchor = if (active) (0 until history.childCount).map { history.getChildAt(it) }.lastOrNull { it.top <= oldY } else null
        val offset = if (anchor != null) oldY - anchor.top else 0
        super.onConfigurationChanged(newConfig)
        if (active) scroll.viewTreeObserver.addOnGlobalLayoutListener(object : android.view.ViewTreeObserver.OnGlobalLayoutListener {
            override fun onGlobalLayout() {
                if (scroll.viewTreeObserver.isAlive) scroll.viewTreeObserver.removeOnGlobalLayoutListener(this)
                if (wasBottom) scroll.fullScroll(View.FOCUS_DOWN) else scroll.scrollTo(0, (anchor?.top ?: oldY) + offset)
            }
        })
    }
    override fun onStop() { stopVoiceConversation(); clock.removeCallbacks(poll); stopLive(); if (voiceActive()) cancelVoice(); super.onStop() }
    override fun onDestroy() { stopNatural(); tts?.shutdown(); recognizer?.destroy(); streamer?.cancel(); voiceUpload.shutdownNow(); voice.stopQuietly(); updater.release(); worker.shutdownNow(); super.onDestroy() }
    override fun onPause() {
        NotifyService.appVisible = false
        if (voice.recording) finishRecording(send = false)
        super.onPause()
    }

    @Deprecated("Android back callback")
    override fun onBackPressed() {
        if (tab == TAB_PROJECTS || tab < 0) super.onBackPressed() else show(TAB_PROJECTS)
    }

    private fun <T> request(work: () -> T, onError: (String) -> Unit = { ui.toast(it) }, scoped: Boolean = true, done: (T) -> Unit) {
        val token = epoch
        worker.execute {
            val result = runCatching(work)
            runOnUiThread {
                if ((scoped && token != epoch) || isFinishing || isDestroyed) return@runOnUiThread
                result.fold(done) { error ->
                    if (error is SessionExpired) login(error.message.orEmpty())
                    else onError(error.message ?: "Falha de conexão.")
                }
            }
        }
    }

    private fun dp(n: Int) = ui.dp(n)
    private fun draftKey(id: String = threadId) = if (id.isEmpty()) "draft:new:$newDraftId" else "draft:$id"
    private fun isLocal() = threadId.startsWith("ext-")
    private fun allTurns() = (older + latest).distinctBy { it.str("id") }
    private fun running() = allTurns().lastOrNull()?.str("status") == "inProgress"
    private fun account(id: String = accountId) = accounts.firstOrNull { it.str("id") == id }
    private fun timestamp(seconds: Double, pattern: String): String = SimpleDateFormat(pattern, Locale("pt", "BR")).apply {
        timeZone = TimeZone.getTimeZone("America/Sao_Paulo")
    }.format(Date((seconds * 1000).toLong()))
    private fun clockTime(seconds: Double) = timestamp(seconds, "HH:mm")
    private fun messageTime(seconds: Double) = timestamp(seconds, "dd/MM/yyyy · HH:mm")
    private fun duration(ms: Long): String {
        val s = (ms / 1000).coerceAtLeast(0)
        return when { s < 60 -> "$s s"; s < 3600 -> "${s / 60} min ${s % 60} s"; else -> "${s / 3600} h ${(s % 3600) / 60} min" }
    }
    private fun ago(ms: Long): String {
        val s = ((System.currentTimeMillis() - ms) / 1000).coerceAtLeast(0)
        return when { s < 60 -> "agora"; s < 3600 -> "há ${s / 60} min"; s < 86400 -> "há ${s / 3600} h"; else -> "há ${s / 86400} d" }
    }
    private fun haptic(kind: Int = HapticFeedbackConstants.CONTEXT_CLICK) { window?.decorView?.performHapticFeedback(kind) }
    /** Gentle breathing animation for "working" indicators. */
    private fun pulse(view: View) {
        android.animation.ObjectAnimator.ofFloat(view, View.ALPHA, 1f, 0.25f).apply {
            duration = 700; repeatMode = android.animation.ValueAnimator.REVERSE; repeatCount = android.animation.ValueAnimator.INFINITE; start()
        }
    }
    private fun dayKey(seconds: Double) = timestamp(seconds, "yyyyMMdd")
    private fun dayLabel(seconds: Double): String {
        val now = System.currentTimeMillis() / 1000.0
        return when (dayKey(seconds)) {
            dayKey(now) -> "Hoje"
            dayKey(now - 86400) -> "Ontem"
            else -> timestamp(seconds, if (timestamp(seconds, "yyyy") == timestamp(now, "yyyy")) "EEE, d 'de' MMMM" else "d 'de' MMMM 'de' yyyy").replaceFirstChar { it.uppercase() }
        }
    }
    /** "Trabalhando · 12 s" keeps counting between server updates. */
    private var liveTimer: Pair<TextView, Double>? = null
    private val timerTick = object : Runnable {
        override fun run() {
            val (view, startedAt) = liveTimer ?: return
            if (view.isAttachedToWindow && startedAt > 0) view.text = " · ${duration(((System.currentTimeMillis() / 1000.0 - startedAt) * 1000).toLong())}"
            clock.postDelayed(this, 1000)
        }
    }
    private fun saveSelection() {
        prefs.edit().putString("accountId", accountId).putString("model", model).putString("effort", effort).apply()
        rememberThreadSelection(threadId)
    }

    private fun rememberThreadSelection(id: String) {
        if (id.isBlank()) return
        prefs.edit().putString("threadSelection:$id", obj("account" to accountId, "model" to model, "effort" to effort).toString()).apply()
    }

    private fun restoreThreadSelection(id: String, accountHint: String = "") {
        val saved = prefs.getString("threadSelection:$id", null)?.let { runCatching { JSONObject(it) }.getOrNull() }
        if (saved != null) {
            accountId = saved.str("account").ifBlank { "codex" }
            model = saved.str("model")
            effort = saved.str("effort")
        } else if (accountHint.isNotBlank() && accountHint != accountId) {
            accountId = accountHint
            model = ""
            effort = ""
        }
    }
    private fun saveThread() {
        prefs.edit().putString("threadId", threadId).putString("threadTitle", threadTitle).apply()
        if (threadId.isNotEmpty() && threadTitle.isNotBlank()) rememberTitles(mapOf(threadId to threadTitle))
        NotifyService.visibleThread = if (tab == TAB_CHAT) threadId else ""
    }
    private fun titleCache(id: String) = runCatching { JSONObject(prefs.getString("titles", "{}") ?: "{}").optString(id) }.getOrDefault("").ifBlank { "Conversa" }
    private fun rememberTitles(titles: Map<String, String>) {
        val stored = runCatching { JSONObject(prefs.getString("titles", "{}") ?: "{}") }.getOrDefault(JSONObject())
        titles.forEach { (k, v) -> stored.put(k, v.take(90)) }
        val keys = stored.keys().asSequence().toList()
        if (keys.size > 400) keys.take(keys.size - 400).forEach { stored.remove(it) }
        prefs.edit().putString("titles", stored.toString()).apply()
    }

    override fun onResume() { super.onResume(); NotifyService.appVisible = true; pollEngines(); NotifyService.visibleThread = if (tab == TAB_CHAT) threadId else "" }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val deep = intent.getStringExtra("openThread").orEmpty()
        if (deep.isNotEmpty() && tab >= 0) openThread(deep, titleCache(deep))
    }
    private fun loadAccounts(done: () -> Unit = {}) = request({ api.call("/api/accounts") }, onError = {}) {
        accounts = it.optJSONArray("accounts").objects(); rotation = it.optJSONObject("rotation") ?: JSONObject(); loadDefaultModels(); done()
    }

    private val modelCatalogs = mutableMapOf<String, List<JSONObject>>()
    private val loadingCatalogs = mutableSetOf<String>()

    private fun loadDefaultModels() {
        for (acc in accounts.filter { it.optBoolean("enabled") }) {
            val id = acc.str("id")
            if (id in modelCatalogs || !loadingCatalogs.add(id)) continue
            request({ api.call("/api/accounts/${enc(id)}/models") }, scoped = false, onError = { loadingCatalogs.remove(id) }) {
                loadingCatalogs.remove(id)
                modelCatalogs[id] = it.optJSONArray("models").objects()
                updateLive()
            }
        }
    }

    private fun catalogModel(id: String, selection: String = ""): JSONObject? {
        val entries = modelCatalogs[id].orEmpty()
        val selected = selection.ifBlank { account(id)?.str("model").orEmpty() }
        return if (selected.isNotEmpty()) entries.firstOrNull { it.str("id") == selected }
        else entries.firstOrNull { it.optBoolean("isDefault") }
    }

    private fun modelName(id: String, selection: String): String {
        val selected = selection.ifBlank { account(id)?.str("model").orEmpty() }
        val entry = catalogModel(id, selection)
        if (entry != null && entry.str("id") != "default") return entry.str("label").ifBlank { prettyModel(entry.str("id")) }
        return selected.takeUnless { it == "default" }.orEmpty().let(::prettyModel)
    }

    private fun prettyModel(id: String): String {
        Regex("^claude-(opus|sonnet|haiku|fable)-(\\d+)(?:-(\\d+))?", RegexOption.IGNORE_CASE).find(id)?.let { m ->
            return m.groupValues[1].replaceFirstChar { it.uppercase() } + " " + m.groupValues[2] + (if (m.groupValues[3].isNotEmpty()) ".${m.groupValues[3]}" else "")
        }
        return mapOf("opus" to "Opus", "sonnet" to "Sonnet", "haiku" to "Haiku", "fable" to "Fable", "best" to "Best")[id.lowercase()] ?: id
    }
    private fun connectSession() {
        request({ api.call("/api/auth/status") }, onError = { if (api.biometricEnabled()) biometricLockScreen("Não foi possível verificar a sessão. Tente novamente.") else login(it) }) {
            if (it.optBoolean("authenticated")) {
                val deep = intent?.getStringExtra("openThread").orEmpty()
                if (deep.isNotEmpty()) { threadId = deep; threadTitle = titleCache(deep); intent?.removeExtra("openThread") }
                shell(if (threadId.isNotEmpty()) TAB_CHAT else TAB_PROJECTS)
                if (NotifyService.enabled(this)) runCatching { NotifyService.start(this) }
            } else { val wasBiometric = api.biometricEnabled(); api.clear(); login(if (wasBiometric) "Sua sessão expirou. Entre novamente." else "") }
        }
    }

    /** Shared entry layout: brand centered in the upper area, actions anchored near the bottom (thumb zone). */
    private fun entryScaffold(subtitle: String): Pair<LinearLayout, LinearLayout> {
        val root = ui.column().apply { setPadding(dp(24), dp(24), dp(24), dp(28)) }
        val brand = ui.column().apply { gravity = Gravity.CENTER }
        brand.addView(ImageView(this).apply { setImageResource(R.drawable.harness_icon); importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO },
            LinearLayout.LayoutParams(dp(88), dp(88)))
        brand.addView(ui.text("Codex Harness", 28f, bold = true).apply { gravity = Gravity.CENTER }, ui.lp(top = 18, bottom = 6))
        brand.addView(ui.text(subtitle, 15f, C.TX2).apply { gravity = Gravity.CENTER }, ui.lp())
        root.addView(brand, ui.lp(MATCH, 0, 1f))
        val panel = ui.column().apply { background = ui.shape(C.PANEL, 22, 1, C.LINE); setPadding(dp(18), dp(20), dp(18), dp(18)) }
        root.addView(panel, ui.lp())
        root.addView(ui.text("nyxrooms.com", 12f, C.TX3).apply { gravity = Gravity.CENTER }, ui.lp(top = 14))
        setContentView(ScrollView(this).apply { isFillViewport = true; setBackgroundColor(C.BG); addView(root) })
        return root to panel
    }

    private fun biometricAvailable(): Boolean {
        if (Build.VERSION.SDK_INT < 30) return Build.VERSION.SDK_INT >= 28
        return runCatching { getSystemService(android.hardware.biometrics.BiometricManager::class.java)
            .canAuthenticate(android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG) == android.hardware.biometrics.BiometricManager.BIOMETRIC_SUCCESS }.getOrDefault(false)
    }

    private fun biometricLockScreen(message: String = "") {
        epoch++; tab = -1
        val (root, panel) = entryScaffold("Sessão protegida por biometria")
        panel.addView(ui.text(message.ifBlank { "Toque no sensor ou use o botão abaixo para entrar." }, 14f, if (message.isBlank()) C.TX2 else C.TX).apply { gravity = Gravity.CENTER }, ui.lp(bottom = 16))
        panel.addView(ui.action("Entrar com digital", primary = true) { unlockWithBiometric() }, ui.lp(MATCH, dp(54), bottom = 8))
        panel.addView(ui.action("Usar senha e código") {
            HDialog(this).setTitle("Entrar com senha?").setMessage("A sessão salva neste aparelho será removida. Depois entre com sua senha e o código enviado por e-mail.")
                .setPositiveButton("Entrar") { _, _ -> NotifyService.stop(this); api.clear(); login() }.setNegativeButton("Cancelar", null).show()
        }, ui.lp(MATCH, dp(46)))
        // Ask for the fingerprint right away on a fresh lock screen; after an error/cancel, wait for a tap.
        if (message.isBlank()) root.post { unlockWithBiometric() }
    }

    private fun offerBiometric() {
        if (api.biometricEnabled() || !biometricAvailable() || prefs.getBoolean("biometricOffered", false)) return
        prefs.edit().putBoolean("biometricOffered", true).apply()
        HDialog(this).setTitle("Entrar com digital?")
            .setMessage("Na próxima vez, o app abre com sua digital em vez de pedir senha e código. Você pode mudar isso em Visão geral › menu.")
            .setPositiveButton("Ativar") { _, _ -> enableBiometric() }.setNegativeButton("Agora não", null).show()
    }

    private fun unlockWithBiometric() {
        if (Build.VERSION.SDK_INT < 28) { biometricLockScreen("Biometria não disponível nesta versão do Android. Entre com senha."); return }
        val cipher = runCatching { api.biometricCipherForUnlock() }.getOrElse { biometricLockScreen("Não consegui acessar a chave biométrica. Entre com senha e código novamente."); return }
        biometricPrompt("Desbloquear sessão", cipher, onSuccess = { result ->
            runCatching { api.unlockBiometric(result) }.onSuccess { connectSession() }
                .onFailure { biometricLockScreen("Não consegui desbloquear a sessão. Entre com senha e código novamente.") }
        }, onError = { biometricLockScreen(it) })
    }

    private fun enableBiometric() {
        if (Build.VERSION.SDK_INT < 28) { ui.toast("A biometria precisa do Android 9 ou mais recente."); return }
        val cipher = runCatching { api.biometricCipherForEnable() }.getOrElse { ui.toast("Não consegui preparar a biometria: ${it.message}"); return }
        biometricPrompt("Ativar desbloqueio por biometria", cipher, onSuccess = { result ->
            runCatching { api.enableBiometric(result) }.onSuccess { ui.toast("Biometria ativada para a sessão salva.") }
                .onFailure { ui.toast("Não consegui ativar a biometria: ${it.message}") }
        }, onError = { ui.toast(it) })
    }

    @android.annotation.TargetApi(28)
    private fun biometricPrompt(title: String, cipher: javax.crypto.Cipher, onSuccess: (javax.crypto.Cipher) -> Unit, onError: (String) -> Unit) {
        runCatching {
        val builder = android.hardware.biometrics.BiometricPrompt.Builder(this).setTitle(title)
            .setSubtitle("Use a biometria cadastrada neste aparelho")
            .setNegativeButton("Cancelar", mainExecutor) { _, _ -> }
        if (Build.VERSION.SDK_INT >= 30) builder.setAllowedAuthenticators(android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG)
        val prompt = builder.build()
        prompt.authenticate(android.hardware.biometrics.BiometricPrompt.CryptoObject(cipher), android.os.CancellationSignal(), mainExecutor,
            object : android.hardware.biometrics.BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: android.hardware.biometrics.BiometricPrompt.AuthenticationResult) {
                    val authenticated = result.cryptoObject?.cipher
                    if (authenticated == null) onError("Não foi possível validar a biometria.") else onSuccess(authenticated)
                }
                override fun onAuthenticationError(code: Int, error: CharSequence) { onError(error.toString()) }
            })
        }.onFailure { onError("Não foi possível abrir a biometria: ${it.message ?: "erro do sistema"}") }
    }

    // ───────────────────────── Login ─────────────────────────

    private fun login(message: String = "", challenge: String = "", hint: String = "") {
        stopVoiceConversation()
        epoch++; tab = -1
        val (_, form) = entryScaffold(if (challenge.isEmpty()) "Entre com sua senha do Web Harness" else "Enviamos um código para $hint")
        val input = ui.field(if (challenge.isEmpty()) "Digite sua senha" else "Código do e-mail").apply {
            id = View.generateViewId()
            inputType = if (challenge.isEmpty()) InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD else InputType.TYPE_CLASS_NUMBER
        }
        form.addView(ui.text(if (challenge.isEmpty()) "Senha" else "Código de verificação", 13f, C.TX2, bold = true).apply { labelFor = input.id }, ui.lp(bottom = 8))
        if (challenge.isEmpty()) {
            val passwordRow = ui.row().apply { background = ui.shape(C.BG, 14, 1, C.LINE) }
            input.background = null
            input.transformationMethod = PasswordTransformationMethod.getInstance()
            passwordRow.addView(input, ui.lp(0, dp(56), 1f))
            val eye = ImageButton(this).apply { background = null; setColorFilter(C.TX) }
            fun updateEye(visible: Boolean) {
                eye.setImageResource(if (visible) R.drawable.ic_eye_off else R.drawable.ic_eye)
                eye.contentDescription = if (visible) "Ocultar senha" else "Mostrar senha"
            }
            updateEye(false)
            eye.setOnClickListener {
                val visible = input.transformationMethod != null
                val selection = input.selectionEnd
                input.transformationMethod = if (visible) null else PasswordTransformationMethod.getInstance()
                if (selection >= 0) input.setSelection(selection)
                updateEye(visible)
            }
            passwordRow.addView(eye, ui.lp(dp(56), dp(56)))
            form.addView(passwordRow)
        } else form.addView(input.apply { background = ui.shape(C.BG, 14, 1, C.LINE); setPadding(dp(16), 0, dp(16), 0) }, ui.lp(MATCH, dp(56)))
        val status = ui.text(message, 14f, C.TX2).apply { visibility = if (message.isBlank()) View.GONE else View.VISIBLE }
        form.addView(status, ui.lp(top = 10))
        lateinit var go: TextView
        go = ui.action(if (challenge.isEmpty()) "Continuar" else "Entrar", primary = true) {
            val value = input.text.toString()
            if (value.isBlank() || !go.isEnabled) return@action
            go.isEnabled = false; status.visibility = View.VISIBLE; status.text = "Conectando…"
            request({
                if (challenge.isEmpty()) api.call("/api/auth/login/start", obj("password" to value))
                else api.call("/api/auth/login/verify", obj("challengeId" to challenge, "code" to value.trim()))
            }, onError = { status.text = it; go.isEnabled = true }) {
                input.text.clear()
                if (challenge.isEmpty()) login(challenge = it.getString("challengeId"), hint = it.str("emailHint"))
                else { shell(TAB_PROJECTS); offerBiometric() }
            }
        }
        form.addView(go, ui.lp(MATCH, dp(54), top = 16))
        if (challenge.isNotEmpty()) form.addView(ui.action("Voltar para a senha") { login() }, ui.lp(MATCH, dp(46), top = 8))
        input.imeOptions = EditorInfo.IME_ACTION_DONE
        input.setOnEditorActionListener { _, id, _ -> if (id == EditorInfo.IME_ACTION_DONE) { go.performClick(); true } else false }
    }

    // ───────────────────────── Shell and tabs ─────────────────────────

    private fun shell(start: Int) {
        val root = ui.column().apply { setBackgroundColor(C.BG) }
        content = FrameLayout(this)
        root.addView(content, ui.lp(MATCH, 0, 1f))
        root.addView(View(this).apply { setBackgroundColor(C.LINE) }, ui.lp(MATCH, 1))
        tabBar = ui.row().apply { setPadding(dp(6), dp(6), dp(6), dp(8)); setBackgroundColor(C.BG) }
        root.addView(tabBar, ui.lp())
        setContentView(root)
        startLive()
        loadAccounts()
        show(start)
    }

    private fun drawTabs() {
        tabBar.removeAllViews()
        listOf(Triple("Conversa", R.drawable.ic_chat, TAB_CHAT), Triple("Projetos", R.drawable.ic_folder, TAB_PROJECTS),
            Triple("Execuções", R.drawable.ic_bolt, TAB_TASKS), Triple("Visão geral", R.drawable.ic_gauge, TAB_OVERVIEW)).forEach { (label, icon, id) ->
            val on = id == tab
            val item = ui.column().apply { gravity = Gravity.CENTER_HORIZONTAL; setOnClickListener { show(id) }; contentDescription = label }
            val frame = FrameLayout(this)
            frame.addView(ImageView(this).apply {
                setImageResource(icon); setColorFilter(if (on) C.LAV else C.TX3)
                background = if (on) ui.shape(0xff23283a.toInt(), 14) else null
                setPadding(dp(12), dp(4), dp(12), dp(4))
            }, FrameLayout.LayoutParams(dp(52), dp(30), Gravity.CENTER))
            if (id == TAB_TASKS && failedTasks > 0) frame.addView(ui.text("$failedTasks", 9.5f, Color.WHITE, bold = true).apply {
                gravity = Gravity.CENTER; background = ui.shape(C.RED, 9); setPadding(dp(4), 0, dp(4), 0); minWidth = dp(16)
            }, FrameLayout.LayoutParams(WRAP, dp(16), Gravity.TOP or Gravity.END))
            item.addView(frame, ui.lp(dp(60), dp(32)))
            item.addView(ui.text(label, 10.5f, if (on) C.TX else C.TX3), ui.lp(WRAP, WRAP, top = 3))
            tabBar.addView(item, ui.lp(0, WRAP, 1f))
        }
    }

    private fun show(target: Int) {
        conversationPermissionKey = null
        if (target != TAB_CHAT || voiceConversation?.draft != draftKey()) stopVoiceConversation()
        epoch++; tab = target; historyPending = false; pollCount = 0
        NotifyService.visibleThread = if (target == TAB_CHAT) threadId else ""
        content.removeAllViews()
        content.alpha = 0f; content.animate().alpha(1f).setDuration(140).start()
        if (target != TAB_CHAT) { liveTimer = null; clock.removeCallbacks(timerTick) }
        drawTabs()
        when (target) {
            TAB_CHAT -> chatTab()
            TAB_PROJECTS -> projectsTab()
            TAB_TASKS -> tasksTab()
            TAB_OVERVIEW -> overviewTab()
        }
    }

    private fun header(kicker: String, title: String, vararg actions: View): LinearLayout {
        val bar = ui.row().apply { setPadding(dp(16), dp(14), dp(12), dp(10)) }
        val titles = ui.column()
        if (kicker.isNotEmpty()) titles.addView(ui.caption(kicker))
        titles.addView(ui.text(title, 21f, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 2))
        bar.addView(titles, ui.lp(0, WRAP, 1f))
        actions.forEach { bar.addView(it, ui.lp(dp(40), dp(40), start = 6)) }
        return bar
    }

    private fun page(): LinearLayout = ui.column().also { content.addView(it, FrameLayout.LayoutParams(MATCH, MATCH)) }

    // ───────────────────────── Conversation tab ─────────────────────────

    /** True while the reader is at the end: new content, images and the keyboard keep it pinned there. */
    private var followLatest = true
    private var unseenNew = false
    private var expansionRevision = 0
    private lateinit var jumpButton: TextView
    private fun scrollToLatest(smooth: Boolean = false) {
        if (!::scroll.isInitialized) return
        expansionRevision++
        history.setPadding(history.paddingLeft, history.paddingTop, history.paddingRight, dp(16))
        followLatest = true; unseenNew = false; updateJump()
        scroll.post { val y = (history.height - scroll.height).coerceAtLeast(0); if (smooth) scroll.smoothScrollTo(0, y) else scroll.scrollTo(0, y) }
    }
    private fun updateJump() {
        if (!::jumpButton.isInitialized) return
        val far = ::scroll.isInitialized && history.height - (scroll.scrollY + scroll.height) > dp(160)
        jumpButton.visibility = if (far || !followLatest && (unseenNew || history.paddingBottom > dp(16))) View.VISIBLE else View.GONE
        jumpButton.text = if (unseenNew && !followLatest) "↓  Novas mensagens" else "↓"
        jumpButton.layoutParams = (jumpButton.layoutParams as FrameLayout.LayoutParams).apply { width = if (unseenNew && !followLatest) WRAP else dp(44) }
        jumpButton.setPadding(if (unseenNew && !followLatest) dp(16) else 0, 0, if (unseenNew && !followLatest) dp(16) else 0, 0)
    }

    private fun openThread(id: String, title: String, cwd: String = "", accountHint: String = "") {
        followLatest = true; unseenNew = false
        threadId = id; threadTitle = title; threadCwd = cwd
        pendingBubble = null; pendingConfirmed = false; refreshAgain = false
        turnViews.clear(); daySeparators.clear(); streams.clear(); streamDone.clear(); clearLiveBubble()
        older = emptyList(); latest = emptyList(); queue = emptyList(); next = ""; rendered = ""; contextSnapshot = null; accessMode = ""; expanded.clear(); collapsed.clear()
        loadHistoryCache(id)
        restoreThreadSelection(id, accountHint.ifBlank { if (id.startsWith("ext-")) "" else "codex" })
        saveThread()
        show(TAB_CHAT)
    }

    private fun chatTab() {
        rendered = ""
        val root = page()
        if (threadId.isEmpty() && newCwd.isEmpty() && threadTitle != "Nova conversa") { chatEmpty(root); return }
        val bar = ui.row().apply { setPadding(dp(12), dp(10), dp(12), dp(10)) }
        bar.addView(ui.iconButton(R.drawable.ic_back, "Projetos") { show(TAB_PROJECTS) })
        val titles = ui.column().apply { setPadding(dp(10), 0, dp(6), 0) }
        val projectName = projectFor(threadCwd.ifEmpty { newCwd })
        titles.addView(ui.text("Codex › ${projectName.ifEmpty { "Sem projeto" }}", 11f, C.TX3).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
        titles.addView(ui.text(threadTitle.ifBlank { "Nova conversa" }, 15.5f, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 1))
        titles.setOnClickListener { haptic(); conversationSwitcher() }
        titles.contentDescription = "Trocar de conversa"
        (titles.getChildAt(1) as? TextView)?.text = "${threadTitle.ifBlank { "Nova conversa" }}  ▾"
        bar.addView(titles, ui.lp(0, WRAP, 1f))
        bar.addView(ui.iconButton(R.drawable.ic_plus, "Nova conversa neste projeto (segure para mais opções)") { haptic(); startNewChat(threadCwd.ifEmpty { newCwd }) }.apply {
            setOnLongClickListener { haptic(HapticFeedbackConstants.LONG_PRESS); newConversationSheet(threadCwd.ifEmpty { newCwd }); true }
        }, ui.lp(dp(40), dp(40), end = 4))
        bar.addView(ui.iconButton(R.drawable.ic_more, "Opções da conversa") { threadMenu() })
        root.addView(bar)
        root.addView(View(this).apply { setBackgroundColor(C.LINE) }, ui.lp(MATCH, 1))

        // Live strip: who answers, with which model, and what it is doing now.
        val live = ui.row().apply { background = ui.shape(C.PANEL, 12, 1, C.LINE); setPadding(dp(12), dp(8), dp(8), dp(8)) }
        liveDot = ui.dot(C.TX3)
        live.addView(liveDot)
        liveText = ui.text("", 12.5f, C.TX2).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }
        live.addView(liveText, ui.lp(0, WRAP, 1f, start = 8))
        stopButton = ui.text("■ Parar", 12f, 0xffffb4b4.toInt(), bold = true).apply {
            background = ui.shape(0xff2c1717.toInt(), 10, 1, 0xff6b2a2a.toInt()); setPadding(dp(10), dp(5), dp(10), dp(5)); visibility = View.GONE
            setOnClickListener { interrupt() }
        }
        live.addView(stopButton)
        root.addView(live, ui.lp(start = 12, end = 12, top = 10))
        parallelAccountText = ui.text("", 11.5f, C.TX3).apply { visibility = View.GONE }
        root.addView(parallelAccountText, ui.lp(start = 24, end = 16, top = 4))
        readOtherActiveAccounts()
        contextBox = ui.column()
        root.addView(contextBox, ui.lp(start = 12, end = 12, top = 6))
        drawContext()

        history = ui.column().apply { setPadding(dp(14), dp(10), dp(14), dp(16)) }
        scroll = ScrollView(this).apply { isFillViewport = true; addView(history) }
        val historyFrame = FrameLayout(this)
        historyFrame.addView(scroll, FrameLayout.LayoutParams(MATCH, MATCH))
        jumpButton = ui.text("↓", 18f, C.TX, bold = true).apply {
            gravity = Gravity.CENTER; contentDescription = "Ir para as mensagens mais recentes"
            background = ui.shape(C.CARD2, 22, 1, C.LINE2); visibility = View.GONE; elevation = dp(4).toFloat()
            setOnClickListener { scrollToLatest(smooth = true) }
        }
        historyFrame.addView(jumpButton, FrameLayout.LayoutParams(dp(44), dp(44), Gravity.END or Gravity.BOTTOM).apply { setMargins(0, 0, dp(16), dp(12)) })
        var touching = false
        scroll.setOnTouchListener { _, e -> touching = e.actionMasked == MotionEvent.ACTION_DOWN || e.actionMasked == MotionEvent.ACTION_MOVE; false }
        scroll.setOnScrollChangeListener { _, _, y, _, _ ->
            val nearEnd = history.height - (y + scroll.height) < dp(120)
            if (nearEnd && history.paddingBottom == dp(16) && (touching || followLatest)) { followLatest = true; unseenNew = false } else if (touching) followLatest = false
            updateJump()
        }
        // Late layout changes (images loading, cards expanding, keyboard opening) keep the end in view.
        val keepEnd = View.OnLayoutChangeListener { _, _, top, _, bottom, _, oldTop, _, oldBottom -> if (followLatest && (bottom - top) != (oldBottom - oldTop)) scroll.post { if (followLatest) scroll.scrollTo(0, (history.height - scroll.height).coerceAtLeast(0)) } }
        history.addOnLayoutChangeListener(keepEnd)
        scroll.addOnLayoutChangeListener(keepEnd)
        root.addView(historyFrame, ui.lp(MATCH, 0, 1f))

        approvalBox = ui.column()
        root.addView(approvalBox, ui.lp(start = 10, end = 10))
        queueBox = ui.column()
        root.addView(queueBox, ui.lp(start = 10, end = 10))

        conversationControls = ui.column().apply { visibility = View.GONE }
        root.addView(conversationControls, ui.lp(start = 10, end = 10))

        // Composer
        val box = ui.column().apply { background = ui.shape(C.INPUT, 18, 1, C.LINE2); setPadding(dp(10), dp(6), dp(10), dp(8)) }
        composerBox = box
        composerHint = ui.text("", 11f, C.TX3).apply { visibility = View.GONE; setPadding(dp(4), dp(4), 0, 0); setOnClickListener { if (voiceStage == 3) stopRefine("Refinamento interrompido — texto mantido.") } }
        box.addView(composerHint)
        engineStrip = ui.row().apply { setPadding(dp(2), dp(2), dp(2), 0) }
        box.addView(engineStrip, ui.lp())
        composer = PasteAwareEditText(this) { uris -> addAttachmentUris(uris) }.apply {
            hint = "Mensagem para o Codex…"; setHintTextColor(C.TX3); setTextColor(C.TX); textSize = 15f; background = null
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_CAP_SENTENCES
            maxLines = 4; setPadding(dp(4), dp(6), dp(4), dp(6))
            setText(prefs.getString(draftKey(), ""))
        }
        attachmentStrip = ui.row()
        box.addView(HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(attachmentStrip) }, ui.lp(bottom = 2))
        val writing = ui.column().apply { addView(composer, ui.lp()) }
        val composerBody = ui.row().apply { gravity = Gravity.BOTTOM }
        composerBody.addView(writing, ui.lp(0, WRAP, 1f))
        box.addView(composerBody, ui.lp())
        recordingBar = ui.row().apply { visibility = View.GONE; setPadding(dp(2), dp(4), dp(2), dp(4)) }
        recordingBar.addView(ui.action("■ Parar e transcrever", primary = true) { finishRecording(send = prefs.getBoolean("voiceAutoSend", false)) }.apply { contentDescription = "Parar gravação e transcrever" }, ui.lp(WRAP, dp(48), end = 8))
        recordingLevel = ui.text("", 12f, C.LAV).apply { maxLines = 1 }
        recordingBar.addView(recordingLevel, ui.lp(0, WRAP, 1f))
        recordingTime = ui.text("0:00", 12.5f, C.TX2, mono = true)
        recordingBar.addView(recordingTime, ui.lp(WRAP, WRAP, start = 8, end = 8))
        recordingBar.addView(ui.text("✕", 16f, C.TX3).apply { setPadding(dp(8), dp(6), dp(8), dp(6)); contentDescription = "Descartar gravação"; setOnClickListener { voice.stopQuietly(); showRecording(false); ui.toast("Gravação descartada.") } })
        box.addView(recordingBar, ui.lp())
        listenBar = ui.row().apply { visibility = View.GONE; setPadding(dp(2), dp(4), dp(2), dp(4)) }
        listenDot = ui.dot(C.RED, 10).also { pulse(it) }
        listenBar.addView(listenDot, ui.lp(dp(10), dp(10), end = 8))
        listenLabel = ui.text("Ouvindo…", 12.5f, C.TX2).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }
        listenBar.addView(listenLabel, ui.lp(0, WRAP, 1f))
        listenBar.addView(ui.text("Cancelar", 12.5f, C.TX3).apply { setPadding(dp(10), dp(8), dp(10), dp(8)); setOnClickListener { cancelVoice() } })
        listenDone = ui.action("Concluir", primary = true) { finishVoice() }
        listenBar.addView(listenDone, ui.lp(WRAP, dp(40), start = 4))
        listenSpinner = ProgressBar(this).apply { visibility = View.GONE; isIndeterminate = true }
        listenBar.addView(listenSpinner, ui.lp(dp(32), dp(32), start = 8))
        listenSendNow = ui.action("Enviar agora", primary = true) { sendCurrentDictation() }.apply { visibility = View.GONE }
        listenBar.addView(listenSendNow, ui.lp(WRAP, dp(40), start = 4))
        box.addView(listenBar, ui.lp())
        val tools = ui.row()
        composerRow = tools
        tools.addView(ui.iconButton(R.drawable.ic_plus, "Anexar") { attachMenu() }, ui.lp(dp(38), dp(38), end = 6))
        settingsChip = ui.text("", 12f, C.TX2).apply {
            background = ui.shape(Color.TRANSPARENT, 11, 1, C.LINE); setPadding(dp(10), dp(7), dp(10), dp(7)); maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.ic_tune, 0, 0, 0); compoundDrawablePadding = dp(6)
            compoundDrawablesRelative[0]?.setBounds(0, 0, dp(16), dp(16)); compoundDrawablesRelative[0]?.setTint(C.TX2)
            setCompoundDrawablesRelative(compoundDrawablesRelative[0], null, null, null)
            setOnClickListener { settingsSheet() }
        }
        tools.addView(settingsChip, ui.lp(0, WRAP, 1f, end = 8))
        val steer = ui.text("Orientar", 12.5f, C.TX).apply {
            background = ui.shape(C.CARD2, 12, 1, C.LINE2); setPadding(dp(12), dp(9), dp(12), dp(9)); visibility = View.GONE
            setOnClickListener { steer() }
        }
        steerButton = steer
        tools.addView(steer, ui.lp(WRAP, WRAP, end = 8))
        reviewButton = ui.iconButton(R.drawable.ic_spellcheck, "Revisar ortografia do texto", C.TX2, bordered = false) { reviewText() }.apply { alpha = 0.4f; tooltipText = "Revisar texto" }
        tools.addView(reviewButton, ui.lp(dp(38), dp(40), end = 2))
        tools.addView(micButton(), ui.lp(dp(40), dp(40), end = 4))
        sendButton = ImageButton(this).apply {
            setImageResource(R.drawable.ic_send); setColorFilter(C.LAV_DARK); contentDescription = "Enviar"
            background = ui.shape(C.LAV, 13)
            setOnClickListener {
                if (composer.text.isBlank() && attachments.isEmpty()) { animate().translationX(dp(6).toFloat()).setDuration(60).withEndAction { animate().translationX(0f).setDuration(60).start() }.start(); return@setOnClickListener }
                haptic(HapticFeedbackConstants.KEYBOARD_TAP)
                animate().scaleX(0.86f).scaleY(0.86f).setDuration(70).withEndAction { animate().scaleX(1f).scaleY(1f).setDuration(110).start() }.start()
                submit()
            }
        }
        conversationStart = ui.text("✦", 20f, C.LAV).apply {
            gravity = Gravity.CENTER
            background = ui.shape(Color.TRANSPARENT, 12)
            contentDescription = "Conversar por voz"
            tooltipText = "Conversar por voz"
            setOnClickListener { haptic(); startVoiceConversation() }
        }
        tools.addView(conversationStart, tools.childCount - 1, ui.lp(dp(40), dp(40), end = 2))
        tools.addView(sendButton!!, ui.lp(dp(44), dp(44), start = 4))
        writing.addView(tools, ui.lp(top = 2))
        drawVoiceConversation()
        root.addView(box, ui.lp(start = 10, end = 10, top = 6, bottom = 8))
        composer.addTextChangedListener(object : android.text.TextWatcher {
            override fun afterTextChanged(s: android.text.Editable?) {
                prefs.edit().putString(draftKey(), s?.toString() ?: "").apply()
                // Editing (or sending) while the accurate pass runs stops it: the user's text wins.
                if (voiceStage == 3 && s?.toString() != voiceLastComposite) stopRefine(null)
                refreshSendState()
                if (!reviewBusy) reviewButton?.alpha = if ((s?.trim()?.length ?: 0) >= 3) 1f else 0.4f
                steer.visibility = if (running() && !s.isNullOrBlank() && canSteer()) View.VISIBLE else View.GONE
            }
            override fun beforeTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
            override fun onTextChanged(s: CharSequence?, a: Int, b: Int, c: Int) {}
        })
        updateLive()
        drawAttachments()
        if (threadId.isNotEmpty()) {
            if (latest.isEmpty() && older.isEmpty()) loadHistoryCache(threadId)
            if (allTurns().isNotEmpty()) drawHistory(false) // instant: memory/disk copy, refreshed below
            readHistory(); readQueue(); readContext(); if (!isLocal()) readApprovals()
        }
        else history.addView(ui.text("Nova conversa em ${projectName.ifEmpty { "Geral" }}. A conversa também aparece no Web Harness.", 14f, C.TX3).apply { gravity = Gravity.CENTER }, ui.lp(top = 40))
    }

    private fun chatEmpty(root: LinearLayout) {
        root.addView(header("Codex Harness", "Conversa"))
        val box = ui.column().apply { gravity = Gravity.CENTER; setPadding(dp(28), 0, dp(28), dp(40)) }
        box.addView(ImageView(this).apply { setImageResource(R.drawable.ic_chat); setColorFilter(C.TX3) }, ui.lp(dp(44), dp(44)))
        box.addView(ui.text("Nenhuma conversa aberta", 17f, bold = true).apply { gravity = Gravity.CENTER }, ui.lp(WRAP, WRAP, top = 14))
        box.addView(ui.text("Abra uma conversa em Projetos ou comece uma nova.", 14f, C.TX2).apply { gravity = Gravity.CENTER }, ui.lp(WRAP, WRAP, top = 6, bottom = 18))
        box.addView(ui.action("+ Nova conversa", primary = true) { newConversationSheet() }, ui.lp(WRAP, dp(46)))
        box.addView(ui.action("Ver projetos") { show(TAB_PROJECTS) }, ui.lp(WRAP, dp(44), top = 10))
        root.addView(box, ui.lp(MATCH, 0, 1f))
    }

    /** Codex and Claude Code take guidance mid-answer; other CLIs only queue. */
    private fun canSteer(): Boolean { val id = currentAnswerer(); return id == "codex" || account(id)?.str("provider") in setOf("codex", "claude-code") }
    private fun currentAnswerer(): String = allTurns().lastOrNull()?.optJSONObject("account")?.str("id")?.ifEmpty { null } ?: accountId

    private fun modelLabel(acc: JSONObject?): String {
        val id = acc?.str("id") ?: accountId
        val name = modelName(id, model).ifBlank {
            if (id in loadingCatalogs) "Buscando modelo…" else "Modelo a confirmar"
        }
        val modelEffort = effort.ifBlank { if (model.isBlank()) acc?.str("effort").orEmpty() else "" }
            .ifBlank { catalogModel(id, model)?.str("defaultEffort").orEmpty() }
        return listOf(acc?.str("label") ?: id, name, effortName(modelEffort)).filter { it.isNotBlank() }.joinToString(" · ")
    }
    private fun effortName(e: String) = mapOf("low" to "Baixo", "medium" to "Médio", "high" to "Alto", "xhigh" to "Muito alto", "minimal" to "Mínimo", "max" to "Máx.")[e] ?: e

    private fun updateLive() {
        if (!::liveText.isInitialized || tab != TAB_CHAT) return
        val turn = allTurns().lastOrNull()
        val busy = turn?.str("status") == "inProgress"
        val recordedAnswerer = turn?.optJSONObject("account")
        val answerer = recordedAnswerer ?: account(if (busy && !isLocal()) "codex" else accountId)
        val who = if (busy) listOf(answerer?.str("label")?.ifBlank { null } ?: if (!isLocal()) "Codex" else "Agente", turn!!.str("model").takeIf { it.isNotBlank() }?.let { prettyModel(it) }.orEmpty()).filter { it.isNotBlank() }.joinToString(" · ") else modelLabel(account())
        val status = if (busy) " · trabalhando há ${duration(((System.currentTimeMillis() / 1000.0) - turn!!.optDouble("startedAt")).toLong() * 1000)}" else " · pronta"
        liveText.text = who + status
        if (::parallelAccountText.isInitialized) {
            parallelAccountText.text = otherActiveAccounts.joinToString(" · ").let { labels ->
                if (labels.isBlank()) "" else "$labels em outras conversas"
            }
            parallelAccountText.visibility = if (otherActiveAccounts.isEmpty()) View.GONE else View.VISIBLE
        }
        liveDot.background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(if (busy) C.LAV else C.GREEN) }
        stopButton.visibility = if (busy) View.VISIBLE else View.GONE
        settingsChip.text = modelLabel(account())
        updateVoiceConversation()
        if (::steerButton.isInitialized && ::composer.isInitialized) steerButton.visibility = if (busy && (composer.text.isNotBlank() || attachments.isNotEmpty()) && canSteer()) View.VISIBLE else View.GONE
        val transcribing = transcribingThread == threadId
        composerHint.visibility = if (busy || transcribing || voice.recording || voiceHint.isNotEmpty()) View.VISIBLE else View.GONE
        composerHint.text = if (voiceHint.isNotEmpty()) voiceHint else if (voice.recording) "Gravando · toque em Parar e transcrever ao terminar" else if (transcribing) "Transcrevendo o áudio… aguarde" else "Em execução · Enviar coloca na fila; Orientar altera a execução atual"
    }

    private fun activeThreadLabel(thread: JSONObject): String {
        val active = thread.optJSONObject("activeAccount")
        val id = active?.str("id").orEmpty().ifBlank { thread.str("accountId") }.ifBlank { "codex" }
        return active?.str("label")?.ifBlank { null } ?: account(id)?.str("label")?.ifBlank { null }
            ?: if (id == "codex") "Codex" else id
    }

    private fun readOtherActiveAccounts() {
        if (tab != TAB_CHAT || activeAccountReadPending) return
        val current = threadId
        activeAccountReadPending = true
        request({ api.call("/api/threads").optJSONArray("threads").objects() },
            onError = { activeAccountReadPending = false }, scoped = false) { threads ->
            activeAccountReadPending = false
            if (tab != TAB_CHAT) return@request
            if (current != threadId) { readOtherActiveAccounts(); return@request }
            otherActiveAccounts = threads.filter { it.str("id") != current && it.optJSONObject("status")?.str("type") == "active" }
                .map(::activeThreadLabel).distinct()
            updateLive()
        }
    }

    private fun readHistory(silent: Boolean = false, before: String = "") {
        if (threadId.isBlank()) return
        if (historyPending) { if (before.isEmpty()) refreshAgain = true; return }
        historyPending = true
        val id = threadId
        val path = "/api/threads/${enc(id)}/history" + if (before.isEmpty()) "" else "?cursor=${enc(before)}"
        // Only the newest page is polled; ask for a full body whenever nothing is shown yet.
        val conditional = before.isEmpty() && latest.isNotEmpty()
        if (!conditional) api.forgetEtag(path)
        request({ if (before.isEmpty()) api.callIfChanged(path) else api.call(path) },
            onError = { historyPending = false; refreshAgain = false; if (!silent) ui.toast(it) }) { result ->
            historyPending = false
            if (refreshAgain) { refreshAgain = false; clock.post { readHistory(silent = true) } }
            if (id != threadId) return@request
            val data = result ?: run { updateLive(); return@request } // 304: unchanged
            if (before.isEmpty()) saveHistoryCache(id, data)
            accessMode = data.str("accessMode")
            val turns = data.optJSONArray("turns").objects()
            data.optJSONObject("thread")?.let { t ->
                t.str("cwd").takeIf { it.isNotBlank() }?.let { threadCwd = it }
                val name = t.str("name").ifBlank { t.str("preview") }
                if (name.isNotBlank() && name != threadTitle) { threadTitle = name; saveThread() }
            }
            if (before.isEmpty()) {
                if (older.isNotEmpty()) {
                    val newIds = turns.map { it.str("id") }.toSet()
                    val oldIds = older.map { it.str("id") }.toSet()
                    older += latest.filter { it.str("id") !in newIds && it.str("id") !in oldIds }
                } else next = data.str("nextCursor")
                latest = turns
            } else { older = turns + older; next = data.str("nextCursor") }
            drawHistory(before.isNotEmpty())
            if (before.isEmpty()) checkVoiceReplies()
        }
    }

    private fun drawContext() {
        if (!::contextBox.isInitialized || tab != TAB_CHAT) return
        contextBox.removeAllViews()
        if (threadId.isEmpty()) return
        val snapshot = contextSnapshot
        val usage = snapshot?.optJSONObject("tokenUsage") ?: snapshot
        val last = usage?.optJSONObject("last") ?: usage?.optJSONObject("lastTokenUsage")
        val used = if (last?.has("totalTokens") == true) last.optDouble("totalTokens", Double.NaN) else last?.optDouble("inputTokens", Double.NaN) ?: Double.NaN
        val capacity = usage?.optDouble("modelContextWindow", Double.NaN)?.takeIf { it.isFinite() } ?: usage?.optDouble("model_context_window", Double.NaN) ?: Double.NaN
        val valid = used.isFinite() && used >= 0 && capacity.isFinite() && capacity > 0
        val percent = if (valid) (100.0 * used / capacity).coerceIn(0.0, 100.0) else 0.0
        val row = ui.row()
        val ringColor = if (percent >= 90) C.RED else if (percent >= 75) C.AMBER else C.LAV
        val ring = object : View(this) {
            private val paint = android.graphics.Paint(android.graphics.Paint.ANTI_ALIAS_FLAG).apply {
                style = android.graphics.Paint.Style.STROKE; strokeWidth = dp(3).toFloat(); strokeCap = android.graphics.Paint.Cap.ROUND
            }
            override fun onDraw(canvas: android.graphics.Canvas) {
                super.onDraw(canvas)
                val inset = paint.strokeWidth / 2 + dp(1)
                val bounds = android.graphics.RectF(inset, inset, width - inset, height - inset)
                paint.color = C.LINE2; canvas.drawArc(bounds, 0f, 360f, false, paint)
                if (valid && percent > 0) { paint.color = ringColor; canvas.drawArc(bounds, -90f, (percent * 3.6).toFloat(), false, paint) }
            }
        }
        ring.contentDescription = if (valid) "Contexto: ${String.format(Locale("pt", "BR"), "%.1f", percent)} por cento usado" else "Contexto aguardando leitura"
        row.addView(ring, ui.lp(dp(24), dp(24), end = 8))
        row.addView(ui.text("Contexto", 11f, C.TX3), ui.lp(WRAP, WRAP, end = 8))
        row.addView(ui.text(if (valid) "${String.format(Locale("pt", "BR"), "%.1f", percent)}% usado" else "aguardando leitura", 11f, C.TX2), ui.lp(0, WRAP, 1f))
        row.addView(ui.text("ⓘ", 13f, C.TX3))
        contextBox.addView(row)
        contextBox.setOnClickListener {
            val fmt = java.text.NumberFormat.getIntegerInstance(Locale("pt", "BR"))
            val details = if (valid) "${fmt.format(used.toLong())} de ${fmt.format(capacity.toLong())} tokens usados; ${fmt.format((capacity - used).coerceAtLeast(0.0).toLong())} restantes. É uma estimativa do último turno e inclui instruções e ferramentas." else if (isLocal()) "Aguardando uma leitura de contexto da conta que está respondendo. Ela pode não estar disponível para este provedor ou após reiniciar o servidor." else "Aguardando uma leitura de tokens do servidor para esta conversa."
            HDialog(this).setTitle("Uso do contexto").setMessage(details).setPositiveButton("Entendi", null).show()
        }
    }

    private fun readContext() {
        if (threadId.isEmpty() || contextPending) return
        val id = threadId; contextPending = true
        request({ api.call("/api/threads/${enc(id)}/context-usage") }, onError = { contextPending = false }, scoped = false) {
            contextPending = false
            if (tab == TAB_CHAT && threadId == id) { contextSnapshot = it.optJSONObject("contextUsage"); drawContext() }
        }
    }

    private fun readApprovals() {
        if (threadId.isEmpty() || isLocal() || approvalsPending) return
        val id = threadId; approvalsPending = true
        request({ api.call("/api/bootstrap").optJSONArray("pending").objects() }, onError = { approvalsPending = false }, scoped = false) { requests ->
            approvalsPending = false
            if (tab != TAB_CHAT || threadId != id) return@request
            approvalBox.removeAllViews()
            requests.filter { it.optJSONObject("params")?.str("threadId") == id }.forEach { approval ->
                val params = approval.optJSONObject("params") ?: JSONObject()
                val requestId = approval.str("id")
                if (requestId.isBlank()) return@forEach
                val card = ui.card(0xff292116.toInt(), 0xff78582c.toInt(), 14, 12)
                card.addView(ui.text("Confirmação necessária", 14f, C.TX, bold = true))
                card.addView(ui.text(params.str("reason").ifBlank { "O Codex precisa da sua decisão para continuar." }, 12.5f, C.TX2), ui.lp(top = 6))
                val command = params.str("command").ifBlank { params.optJSONArray("commandActions").objects().joinToString("\n") { it.str("command") }.trim() }
                if (command.isNotBlank()) card.addView(ui.text(command, 12f, C.TX, mono = true).apply { setTextIsSelectable(true) }, ui.lp(top = 6))
                val actions = ui.column()
                listOf("Permitir agora" to "accept", "Permitir nesta sessão" to "acceptForSession", "Recusar" to "decline").forEach { (label, decision) ->
                    actions.addView(ui.action(label) {
                        request({ api.call("/api/threads/${enc(id)}/approval", obj("requestId" to requestId, "decision" to decision)) }) { ui.toast("Decisão enviada."); readApprovals() }
                    }, ui.lp(MATCH, dp(40), top = 5))
                }
                card.addView(actions); approvalBox.addView(card, ui.lp(bottom = 6))
            }
        }
    }

    private fun changeAccess(mode: String, dialog: android.app.Dialog) {
        if (mode == accessMode) return
        val id = threadId
        val explanation = if (mode == "automatic") "Comandos podem ser executados sem confirmação. Pedidos pendentes podem ser liberados; as permissões completas valem no próximo turno." else "Os próximos pedidos exigirão aprovação quando necessário. O turno atual conserva as permissões com que começou."
        HDialog(this).setTitle(if (mode == "automatic") "Ativar modo automático?" else "Pedir aprovação?").setMessage(explanation)
            .setPositiveButton("Confirmar") { _, _ ->
                request({ api.call("/api/threads/${enc(id)}/access-mode", obj("mode" to mode)) }) { result ->
                    if (threadId == id) { accessMode = result.str("mode"); dialog.dismiss(); settingsSheet(); readHistory(silent = true) }
                    ui.toast("Permissões atualizadas.")
                }
            }.setNegativeButton("Cancelar", null).show()
    }

    private fun readQueue() {
        if (threadId.isBlank()) return
        val id = threadId
        request({ api.call("/api/threads/${enc(id)}/queue").optJSONArray("items").objects() }, onError = {}) {
            if (id != threadId) return@request
            if (it.map { q -> q.str("id") } != queue.map { q -> q.str("id") }) { queue = it; drawQueue() }
        }
    }

    private fun queuedText(item: JSONObject): String = item.str("prompt").ifBlank {
        (item.optJSONArray("input") ?: item.optJSONObject("submission")?.optJSONArray("input")).objects()
            .filter { it.str("type") == "text" }.joinToString("\n") { it.str("text") }
    }.ifBlank { "Mensagem na fila" }

    private fun drawQueue() {
        if (!::queueBox.isInitialized) return
        queueBox.removeAllViews()
        for (item in queue) {
            val card = ui.card(0xff171a26.toInt(), 0xff33406a.toInt(), 14, 10)
            val top = ui.row()
            top.addView(ui.statusPill("info", "Na fila"))
            val created = item.optDouble("createdAt", 0.0)
            if (created > 0) top.addView(ui.text("  enviada às ${clockTime(created / 1000)}", 11f, C.TX3))
            card.addView(top)
            card.addView(ui.text(queuedText(item), 13.5f).apply { maxLines = 3; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 6, bottom = 8))
            val actions = ui.row()
            actions.addView(ui.action("Orientar agora") {
                request({ api.call("/api/threads/${enc(threadId)}/queue/${enc(item.str("id"))}", JSONObject()) }) { readQueue(); readHistory(silent = true) }
            }, ui.lp(WRAP, dp(36), end = 8))
            actions.addView(ui.action("Remover") {
                request({ api.call("/api/threads/${enc(threadId)}/queue/${enc(item.str("id"))}", method = "DELETE") }) { readQueue() }
            }, ui.lp(WRAP, dp(36)))
            card.addView(actions)
            queueBox.addView(card, ui.lp(top = 6))
        }
    }

    private var refreshAgain = false
    private var sendButton: ImageButton? = null
    private fun refreshSendState() {
        val ready = ::composer.isInitialized && (composer.text.isNotBlank() || attachments.isNotEmpty())
        sendButton?.animate()?.alpha(if (ready) 1f else 0.4f)?.setDuration(120)?.start()
    }

    // ── Disk cache of the newest page: a reopened conversation shows instantly, then refreshes. ──
    private fun historyCacheFile(id: String) = java.io.File(cacheDir, "history-" + Integer.toHexString(id.hashCode()) + "-" + id.length + ".json")
    private fun saveHistoryCache(id: String, data: JSONObject) {
        val text = runCatching { data.toString() }.getOrNull() ?: return
        if (text.length > 3_000_000) return
        worker.execute { runCatching { historyCacheFile(id).writeText(text) } }
    }
    private fun loadHistoryCache(id: String): Boolean {
        val data = runCatching { JSONObject(historyCacheFile(id).readText()) }.getOrNull() ?: return false
        latest = data.optJSONArray("turns").objects(); next = data.str("nextCursor")
        return latest.isNotEmpty()
    }

    // ── Live events (/api/events, the stream the web uses): the chat reacts in real time. ──
    @Volatile private var liveRunning = false
    @Volatile private var liveConnected = false
    private var liveThreadWorker: Thread? = null
    private var liveLastId = ""
    private val streams = HashMap<String, StringBuilder>()
    private val streamDone = HashSet<String>()
    private val completedLiveTurns = LinkedHashSet<String>()
    private var liveBubble: LinearLayout? = null
    private var streamBody: LinearLayout? = null
    private var liveItemId = ""
    private var liveTurnId = ""
    private var streamDrawQueued = false
    private val refreshSoon = Runnable { if (tab == TAB_CHAT) readHistory(silent = true) }
    private fun scheduleRefresh(delayMs: Long = 150) { clock.removeCallbacks(refreshSoon); clock.postDelayed(refreshSoon, delayMs) }

    private fun startLive() {
        if (liveRunning) return
        liveRunning = true
        liveThreadWorker = Thread({ liveLoop() }, "harness-live").apply { isDaemon = true; start() }
    }
    private fun stopLive() { liveRunning = false; liveConnected = false; liveThreadWorker?.interrupt(); liveThreadWorker = null }

    private fun liveLoop() {
        var backoff = 2000L
        while (liveRunning) {
            val cookie = api.cookieHeader()
            if (cookie.isEmpty()) { liveRunning = false; return }
            var conn: javax.net.ssl.HttpsURLConnection? = null
            try {
                conn = java.net.URL("$BASE/api/events").openConnection() as javax.net.ssl.HttpsURLConnection
                conn.connectTimeout = 12000; conn.readTimeout = 60000 // heartbeat every 20 s
                conn.setRequestProperty("Accept", "text/event-stream")
                conn.setRequestProperty("Cookie", cookie)
                if (liveLastId.isNotEmpty()) conn.setRequestProperty("Last-Event-ID", liveLastId)
                if (conn.responseCode !in 200..299) error("HTTP ${conn.responseCode}")
                val connectedAt = System.currentTimeMillis()
                liveConnected = true; backoff = 2000L
                runOnUiThread { scheduleRefresh(0) } // catch up on whatever happened while disconnected
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { reader ->
                    val data = StringBuilder()
                    while (liveRunning) {
                        val line = reader.readLine() ?: break
                        if (line.startsWith("data:")) data.append(line.substring(5).trim())
                        else if (line.isEmpty() && data.isNotEmpty()) {
                            val event = runCatching { JSONObject(data.toString()) }.getOrNull()
                            data.setLength(0)
                            if (event != null) {
                                liveLastId = event.optString("id")
                                // Replayed backlog only matters as "something changed"; old deltas are dropped.
                                val fresh = eventMillis(event.optString("at")) >= connectedAt - 15_000
                                runOnUiThread { onLiveEvent(event, fresh) }
                            }
                        }
                    }
                }
            } catch (_: InterruptedException) { return
            } catch (_: Exception) { /* network change or server restart: reconnect */ }
            finally { liveConnected = false; runCatching { conn?.disconnect() } }
            if (!liveRunning) return
            try { Thread.sleep(backoff) } catch (_: InterruptedException) { return }
            backoff = (backoff * 2).coerceAtMost(30_000L)
        }
    }
    private fun eventMillis(at: String) = runCatching { java.time.Instant.parse(at).toEpochMilli() }.getOrDefault(0L)

    private fun onLiveEvent(event: JSONObject, fresh: Boolean) {
        if (isFinishing || isDestroyed) return
        val type = event.optString("type")
        val data = event.optJSONObject("data") ?: return
        if (type == "task-updated" || type == "task-removed") { if (tab == TAB_TASKS) tasksTab(refreshOnly = true); return }
        val params = data.optJSONObject("params")
        if (fresh && (type == "turn-completed" || type == "turn-accepted" ||
                (type == "codex-event" && data.str("method") == "turn/started"))) readOtherActiveAccounts()
        if (tab != TAB_CHAT || threadId.isEmpty()) return
        val eventThread = data.optString("threadId").ifBlank { params?.optString("threadId").orEmpty() }
        if (eventThread != threadId) return
        when (type) {
            "codex-event" -> {
                val method = data.optString("method")
                when {
                    method == "item/agentMessage/delta" -> if (fresh) liveDelta(params ?: return)
                    method.endsWith("Delta") || method.endsWith("/delta") -> {} // reasoning/command output: the next item event refreshes
                    else -> scheduleRefresh()
                }
            }
            "thread-queue-changed" -> { readQueue(); scheduleRefresh() }
            "server-request", "request-resolved" -> { if (!isLocal()) readApprovals(); scheduleRefresh() }
            "thread-usage" -> readContext()
            "turn-completed" -> {
                if (fresh) {
                    val turn = data.optJSONObject("turn")
                    val turnId = turn?.str("id").orEmpty()
                    if (turnId.isNotEmpty()) {
                        completedLiveTurns += turnId
                        if (completedLiveTurns.size > 128) completedLiveTurns.remove(completedLiveTurns.first())
                    }
                    checkVoiceReplies(turn)
                }
                if (fresh && prefs.getBoolean("voiceReadAnswers", false) && sentByVoice.isNotEmpty() && (sentByVoice == threadId || sentByVoice == "new")) {
                    sentByVoice = ""
                    data.optJSONObject("turn")?.optJSONArray("items").objects().lastOrNull { it.str("type") == "agentMessage" && it.str("text").isNotBlank() }?.let { speak(it.str("text")) }
                        ?: clock.postDelayed({ allTurns().lastOrNull()?.optJSONArray("items").objects().lastOrNull { it.str("type") == "agentMessage" }?.let { speak(it.str("text")) } }, 1500)
                }
                if (fresh && data.optJSONObject("turn")?.optString("status") == "completed") haptic(HapticFeedbackConstants.CONFIRM.takeIf { Build.VERSION.SDK_INT >= 30 } ?: HapticFeedbackConstants.LONG_PRESS)
                scheduleRefresh(0) }
            else -> scheduleRefresh()
        }
    }

    private fun liveDelta(params: JSONObject) {
        val itemId = params.str("itemId").ifBlank { params.optJSONObject("item")?.str("id").orEmpty() }
        val turnId = params.str("turnId")
        val delta = params.str("delta")
        if (itemId.isEmpty() || delta.isEmpty() || turnId in completedLiveTurns || itemId in streamDone) return
        if (itemId !in streams && streamInHistory(allTurns(), turnId, itemId)) {
            streamDone += itemId
            return
        }
        streams.getOrPut(itemId) { StringBuilder() }.append(delta)
        liveItemId = itemId
        liveTurnId = turnId
        if (streamDrawQueued) return
        streamDrawQueued = true
        clock.postDelayed({ streamDrawQueued = false; drawLiveBubble() }, 180)
    }

    private fun streamInHistory(turns: List<JSONObject>, turnId: String, itemId: String): Boolean =
        turns.any { turn ->
            (turnId.isNotEmpty() && turn.str("id") == turnId &&
                turn.str("status") in setOf("completed", "interrupted", "failed", "cancelled")) ||
                turn.optJSONArray("items").objects().any { it.str("id") == itemId && it.str("text").isNotBlank() }
        }

    private fun drawLiveBubble() {
        if (tab != TAB_CHAT || !::history.isInitialized || liveItemId.isEmpty()) return
        val text = streams[liveItemId]?.toString().orEmpty()
        if (text.isBlank()) return
        val bubble = liveBubble ?: ui.column().also { b ->
            b.addView(ui.text("Escrevendo…", 11.5f, C.LAV, bold = true), ui.lp(bottom = 4))
            streamBody = ui.column().also { b.addView(it) }
            b.layoutParams = ui.lp(top = 4, bottom = 14)
            liveBubble = b
        }
        streamBody?.let { body ->
            body.removeAllViews()
            md.render(text, body, richPreviews = false)
        }
        if (bubble.parent !== history) { (bubble.parent as? ViewGroup)?.removeView(bubble); history.addView(bubble) }
        else if (history.indexOfChild(bubble) != history.childCount - 1) { history.removeView(bubble); history.addView(bubble) }
        if (followLatest) scroll.post { scroll.scrollTo(0, (history.height - scroll.height).coerceAtLeast(0)) }
    }

    private fun clearLiveBubble() {
        liveBubble?.let { (it.parent as? ViewGroup)?.removeView(it) }
        liveBubble = null
        streamBody = null
        liveItemId = ""
        liveTurnId = ""
    }

    /** Target of drawTurn and its helpers: the container of the turn being drawn. */
    private lateinit var sink: LinearLayout
    /** turnId -> (fingerprint, view). Only turns whose data or UI state changed are rebuilt. */
    private val turnViews = HashMap<String, Pair<String, View>>()
    private val daySeparators = HashMap<String, View>()
    private var pendingBubble: View? = null
    private var pendingText = ""
    private var pendingConfirmed = false

    private fun drawHistory(prepend: Boolean) {
        val turns = allTurns()
        // Cheap change check: per-turn strings are reused for the per-turn cache below.
        val turnPrints = turns.mapIndexed { index, turn ->
            val id = turn.str("id")
            "${index == turns.lastIndex}|${id in expanded}|${id in collapsed}|$turn"
        }
        val fingerprint = next + "\u0000" + turnPrints.joinToString("\u0001")
        updateLive()
        if (pendingConfirmed) { pendingConfirmed = false; clearPendingMessage() }
        if (liveItemId.isNotEmpty() && streamInHistory(turns, liveTurnId, liveItemId)) {
            streamDone += liveItemId
            streams.remove(liveItemId)
            clearLiveBubble()
        }
        if (fingerprint == rendered && (liveBubble == null || liveBubble?.parent === history)) return
        rendered = fingerprint
        val previousHeight = history.height
        val previousY = scroll.scrollY
        val atBottom = previousHeight - (previousY + scroll.height) < dp(120)
        val wanted = ArrayList<View>(turns.size + 2)
        if (next.isNotEmpty()) wanted += ui.action("Carregar mensagens anteriores") { readHistory(before = next) }.apply {
            layoutParams = ui.lp(WRAP, dp(40), bottom = 10).apply { gravity = Gravity.CENTER_HORIZONTAL }
        }
        val alive = HashSet<String>()
        val firstDraw = history.childCount == 0
        var lastDay = ""
        turns.forEachIndexed { index, turn ->
            val stamp = turn.optDouble("queuedAt", 0.0).takeIf { it > 0 } ?: turn.optDouble("startedAt", 0.0)
            if (stamp.isFinite() && stamp > 0) {
                val day = dayKey(stamp)
                if (day != lastDay) {
                    lastDay = day
                    wanted += daySeparators.getOrPut(day) {
                        ui.row().apply {
                            gravity = Gravity.CENTER
                            addView(ui.text(dayLabel(stamp), 11f, C.TX3, bold = true).apply { background = ui.shape(C.CARD, 10, 1, C.LINE); setPadding(dp(10), dp(3), dp(10), dp(3)) })
                            layoutParams = ui.lp(top = 8, bottom = 10)
                        }
                    }
                }
            }
            val id = turn.str("id").ifBlank { "#$index" }
            alive += id
            val cached = turnViews[id]
            val view = if (cached != null && cached.first == turnPrints[index]) cached.second else {
                sink = ui.column()
                drawTurn(turn, index == turns.lastIndex)
                sink.layoutParams = ui.lp()
                // New turns slide in; a turn that only changed (streaming, status) just swaps.
                if (cached == null && !firstDraw && !prepend) { sink.alpha = 0f; sink.translationY = dp(14).toFloat(); sink.animate().alpha(1f).translationY(0f).setDuration(220).start() }
                turnViews[id] = turnPrints[index] to sink
                sink
            }
            wanted += view
        }
        turnViews.keys.retainAll(alive)
        // The optimistic bubble disappears once the server shows the message.
        if (pendingBubble != null && turns.any { t -> t.optJSONArray("items").objects().any { it.str("type") == "userMessage" && it.optJSONArray("content").objects().any { c -> c.str("text").trim() == pendingText } } }) pendingBubble = null
        pendingBubble?.let { wanted += it }
        liveBubble?.let { wanted += it }
        if (turns.isEmpty() && pendingBubble == null) wanted += ui.text("Sem mensagens ainda.", 14f, C.TX3).apply { layoutParams = ui.lp(top = 30) }
        // Reconcile children in place: unchanged turns keep their views (no Markdown/image rebuild).
        var i = 0
        while (i < wanted.size) {
            val v = wanted[i]
            if (i < history.childCount && history.getChildAt(i) === v) { i++; continue }
            (v.parent as? ViewGroup)?.removeView(v)
            history.addView(v, i)
            i++
        }
        while (history.childCount > wanted.size) history.removeViewAt(history.childCount - 1)
        if (!prepend && previousHeight > 0 && !atBottom) followLatest = followLatest && atBottom
        val revision = expansionRevision
        scroll.post {
            if (revision != expansionRevision) return@post
            when {
                prepend -> scroll.scrollTo(0, previousY + history.height - previousHeight)
                followLatest || previousHeight == 0 -> { followLatest = true; scroll.scrollTo(0, (history.height - scroll.height).coerceAtLeast(0)) }
                else -> { scroll.scrollTo(0, previousY); if (history.height > previousHeight) unseenNew = true }
            }
            updateJump()
        }
    }

    /** Shows the sent message immediately, before the server confirms it. */
    private fun showPendingMessage(text: String, files: Int) {
        if (!::history.isInitialized || tab != TAB_CHAT) return
        pendingBubble?.let { (it.parent as? ViewGroup)?.removeView(it) }
        pendingText = text
        val bubble = ui.column().apply { background = ui.shape(C.BLUE, 18, 1, C.BLUE_LINE); setPadding(dp(14), dp(10), dp(14), dp(10)); alpha = 0.75f }
        if (text.isNotBlank()) bubble.addView(ui.text(text, 15f, 0xffeef3ff.toInt()))
        bubble.addView(ui.text(if (files > 0) "Enviando com $files anexo${if (files > 1) "s" else ""}…" else "Enviando…", 11f, 0xffaab6dc.toInt()).apply { gravity = Gravity.END }, ui.lp(top = 6))
        bubble.layoutParams = ui.lp(WRAP, WRAP, top = 6, bottom = 10, start = 40).apply { gravity = Gravity.END }
        pendingBubble = bubble
        history.addView(bubble)
        scrollToLatest()
    }
    private fun clearPendingMessage() { pendingBubble?.let { (it.parent as? ViewGroup)?.removeView(it) }; pendingBubble = null }

    private fun drawTurn(turn: JSONObject, isLast: Boolean) {
        val items = turn.optJSONArray("items").objects()
        val status = turn.str("status")
        val busy = status == "inProgress"
        val user = items.firstOrNull { it.str("type") == "userMessage" }
        if (user != null) userBubble(user, turn)
        val agents = items.filter { it.str("type") == "agentMessage" && it.str("text").isNotBlank() }
        val final = agents.lastOrNull { it.str("phase") == "final_answer" } ?: if (!busy) agents.lastOrNull() else null
        val steps = items.filter { item ->
            when (val type = item.str("type")) {
                "reasoning" -> reasoningText(item).isNotBlank()
                "userMessage" -> item !== user
                "agentMessage" -> item !== final && item.str("text").isNotBlank()
                else -> type in TOOL_TYPES
            }
        }
        if (steps.isNotEmpty() || busy) workCard(turn, steps, busy, final != null)
        if (final != null) {
            val acc = turn.optJSONObject("account")
            val box = ui.column()
            box.addView(ui.text(listOf(acc?.str("label")?.ifBlank { null } ?: "Codex", turn.str("model").takeIf { it.isNotBlank() }?.let { prettyModel(it) }.orEmpty()).filter { it.isNotBlank() }.joinToString(" · "), 11.5f, providerColor(acc?.str("provider").orEmpty()), bold = true), ui.lp(bottom = 4))
            md.render(final.str("text"), box)
            val completedAt = turn.optDouble("completedAt", 0.0)
            if (!busy && completedAt.isFinite() && completedAt > 0) box.addView(ui.text("Concluída em ${messageTime(completedAt)}", 11f, C.TX3), ui.lp(top = 4))
            val ms = turn.optLong("durationMs").takeIf { it > 0 } ?: ((turn.optDouble("completedAt") - turn.optDouble("startedAt")) * 1000).toLong()
            val footer = ui.row()
            if (ms > 0 && !busy) footer.addView(ui.pill("⏱ Trabalhou por ${duration(ms)}"), ui.lp(WRAP, WRAP, end = 6))
            val answerText = final.str("text")
            footer.addView(ui.pill("Copiar").apply { contentDescription = "Copiar resposta"; setPadding(dp(10), dp(4), dp(10), dp(4)); setOnClickListener { haptic(); copyText(answerText) } })
            footer.addView(ui.pill("Ouvir").apply { contentDescription = "Ouvir resposta"; setPadding(dp(10), dp(4), dp(10), dp(4)); setOnClickListener { haptic(); if (voiceConversation != null) ui.toast("Use Falar para interromper a leitura da conversa por voz.") else if (speaking()) { stopSpeaking(); text = "Ouvir" } else { speak(answerText); text = "Parar" } } }, ui.lp(WRAP, WRAP, start = 6))
            footer.addView(ui.pill("Citar").apply { contentDescription = "Citar na próxima mensagem"; setPadding(dp(10), dp(4), dp(10), dp(4)); setOnClickListener { haptic(); quoteIntoComposer(answerText) } }, ui.lp(WRAP, WRAP, start = 6))
            footer.addView(ui.pill("Compartilhar").apply { contentDescription = "Compartilhar resposta"; setPadding(dp(10), dp(4), dp(10), dp(4)); setOnClickListener {
                startActivity(android.content.Intent.createChooser(android.content.Intent(android.content.Intent.ACTION_SEND).setType("text/plain").putExtra(android.content.Intent.EXTRA_TEXT, answerText), "Compartilhar resposta"))
            } }, ui.lp(WRAP, WRAP, start = 6))
            box.addView(footer, ui.lp(WRAP, WRAP, top = 2))
            sink.addView(box, ui.lp(top = 4, bottom = 14))
            if (isLast && !busy) decision(final.str("text"))?.let { decisionCard(it) }
        }
        if (final == null && !busy && steps.isEmpty() && status in setOf("interrupted", "failed")) stopNotice(turn, user)
        else if (status == "failed" && !turn.isNull("error")) {
            val message = turn.optJSONObject("error")?.str("message") ?: turn.str("error")
            if (message.isNotBlank()) sink.addView(ui.text(message, 12.5f, 0xffff9c9c.toInt()).apply {
                background = ui.shape(0xff221213.toInt(), 10, 1, 0xff3d1d1e.toInt()); setPadding(dp(10), dp(8), dp(10), dp(8))
            }, ui.lp(bottom = 12))
        }
    }

    /** Puts a short quote of the answer at the top of the composer, ready for a follow-up. */
    private fun quoteIntoComposer(text: String) {
        if (!::composer.isInitialized) return
        val excerpt = text.trim().lines().filter { it.isNotBlank() }.take(4).joinToString("\n") { "> " + it.take(200) }
        val current = composer.text.toString()
        composer.setText(if (current.isBlank()) "$excerpt\n\n" else "$excerpt\n\n$current")
        composer.setSelection(composer.text.length)
        composer.requestFocus()
        (getSystemService(INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager).showSoftInput(composer, 0)
    }

    private fun providerColor(provider: String) = when (provider) { "claude-code" -> C.ORANGE; "antigravity" -> C.CYAN; else -> C.LAV }

    private fun userBubble(item: JSONObject, turn: JSONObject) {
        val content = item.optJSONArray("content").objects()
        val raw = content.filter { it.str("type") == "text" }.joinToString("\n") { it.str("text") }
        val sentFiles = mutableListOf<Triple<String, String, String>>() // name, mime, api path
        val text = raw.replace(Regex("\\[Arquivo anexado]\\s*\\n([^\\n]+)\\n\\[/Arquivo anexado]")) { m ->
            runCatching {
                val f = JSONObject(m.groupValues[1]); val stored = f.str("path").substringAfterLast('/')
                if (f.str("name").isBlank() || !Regex("^[a-zA-Z0-9._-]{1,200}$").matches(stored)) m.value
                else { sentFiles += Triple(f.str("name"), f.str("mime").ifBlank { "application/octet-stream" }, "/api/files/${enc(threadId)}/${enc(stored)}?name=${enc(f.str("name"))}"); "" }
            }.getOrDefault(m.value)
        }.trim()
        val sentImages = content.filter { it.str("type") == "localImage" && it.str("path").isNotBlank() }.map { "/api/images/${enc(threadId)}/${enc(it.str("path").substringAfterLast('/'))}" }
        val attachments = 0
        val bubble = ui.column().apply { background = ui.shape(C.BLUE, 18, 1, C.BLUE_LINE).apply { cornerRadii = floatArrayOf(dp(18f), dp(18f), dp(18f), dp(18f), dp(6f), dp(6f), dp(18f), dp(18f)) }; setPadding(dp(14), dp(10), dp(14), dp(10)) }
        if (text.isNotBlank()) bubble.addView(ui.text(text.trim(), 15f, 0xffeef3ff.toInt()).apply { setTextIsSelectable(true) })
        if (sentImages.isNotEmpty() || sentFiles.isNotEmpty()) {
            val strip = ui.row()
            sentImages.forEach { path ->
                strip.addView(ImageView(this).apply {
                    scaleType = ImageView.ScaleType.CENTER_CROP; background = ui.shape(0xff1a2b4a.toInt(), 10); clipToOutline = true; outlineProvider = android.view.ViewOutlineProvider.BACKGROUND
                    contentDescription = "Imagem enviada"; setOnClickListener { showApiImage(path, "Imagem enviada") }
                    loadApiImage(path, this)
                }, ui.lp(dp(92), dp(92), end = 6))
            }
            sentFiles.forEach { (name, mime, path) ->
                strip.addView(ui.text("📄 ${name.take(22)}", 12f, 0xffdbe4ff.toInt()).apply {
                    background = ui.shape(0xff1a2b4a.toInt(), 10, 1, 0xff3a5a90.toInt()); setPadding(dp(10), dp(8), dp(10), dp(8)); maxLines = 1
                    setOnClickListener { previewFile(name, mime) { api.bytes(path) } }
                }, ui.lp(WRAP, WRAP, end = 6))
            }
            bubble.addView(HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(strip) }, ui.lp(top = if (text.isNotBlank()) 8 else 0))
        }
        val queuedAt = turn.optDouble("queuedAt", 0.0)
        val startedAt = turn.optDouble("startedAt", 0.0)
        val stamp = if (queuedAt.isFinite() && queuedAt > 0) queuedAt else startedAt
        if (stamp.isFinite() && stamp > 0) {
            val prefix = if (queuedAt > 0) "Enviada" else "Início do turno"
            val waited = if (queuedAt > 0 && startedAt - queuedAt >= 5) " · esperou ${duration(((startedAt - queuedAt) * 1000).toLong())} na fila" else ""
            bubble.addView(ui.text("$prefix: ${messageTime(stamp)}$waited", 11f, 0xffaab6dc.toInt()).apply { gravity = Gravity.END }, ui.lp(top = 6))
        }
        sink.addView(bubble, ui.lp(WRAP, WRAP, top = 6, bottom = 10, start = 40).apply { gravity = Gravity.END })
    }
    private fun dp(f: Float) = f * resources.displayMetrics.density

    private fun scrollToExpansion(header: View) {
        followLatest = false
        val revision = ++expansionRevision
        val viewport = scroll
        val observer = viewport.viewTreeObserver
        observer.addOnPreDrawListener(object : ViewTreeObserver.OnPreDrawListener {
            override fun onPreDraw(): Boolean {
                if (revision == expansionRevision && viewport === scroll && header.isAttachedToWindow) {
                    val bounds = android.graphics.Rect(0, 0, header.width, header.height)
                    viewport.offsetDescendantRectToMyCoords(header, bounds)
                    // Leave enough room to anchor a header even when it is in the final turn.
                    val last = history.getChildAt(history.childCount - 1)
                    val contentBottom = last.bottom + (last.layoutParams as LinearLayout.LayoutParams).bottomMargin
                    val padding = maxOf(dp(16), bounds.top + viewport.height - contentBottom)
                    if (history.paddingBottom != padding) {
                        history.setPadding(history.paddingLeft, history.paddingTop, history.paddingRight, padding)
                        return false
                    }
                    viewport.scrollTo(0, bounds.top)
                    updateJump()
                }
                if (observer.isAlive) observer.removeOnPreDrawListener(this)
                else viewport.viewTreeObserver.removeOnPreDrawListener(this)
                return true
            }
        })
    }

    /** "Trabalhando" card: every tool call of the turn, collapsible, newest state on top. */
    private fun workCard(turn: JSONObject, steps: List<JSONObject>, busy: Boolean, hasFinal: Boolean) {
        val id = turn.str("id")
        // Keep progress visible while working or when there is no final answer to replace it.
        // Once an answer arrives, default to a compact card; the details remain available on tap.
        val openByDefault = busy || !hasFinal
        val open = if (openByDefault) id !in collapsed else id in expanded
        val card = ui.card(C.PANEL, C.LINE, 16, 0)
        val head = ui.row().apply { setPadding(dp(12), dp(10), dp(12), dp(10)) }
        head.addView(ui.dot(if (busy) C.LAV else C.GREEN).also { if (busy) pulse(it) })
        val ms = if (busy) ((System.currentTimeMillis() / 1000.0 - turn.optDouble("startedAt")) * 1000).toLong()
        else turn.optLong("durationMs").takeIf { it > 0 } ?: 0
        head.addView(ui.text(if (busy) "Trabalhando" else "Trabalhou", 13f, bold = true), ui.lp(WRAP, WRAP, start = 8))
        val timer = ui.text(if (ms > 0) " · ${duration(ms)}" else "", 12.5f, C.TX3)
        head.addView(timer)
        if (busy) { liveTimer = timer to turn.optDouble("startedAt"); clock.removeCallbacks(timerTick); clock.postDelayed(timerTick, 1000) }
        head.addView(ui.space(), ui.lp(0, 1, 1f))
        head.addView(ui.text("${steps.size} etapa${if (steps.size == 1) "" else "s"} ${if (open) "▴" else "▾"}", 12f, C.TX3))
        head.tag = "work-header:$id"
        head.setOnClickListener {
            followLatest = false
            if (openByDefault) { if (!collapsed.remove(id)) collapsed += id } else { if (!expanded.remove(id)) expanded += id }
            rendered = ""; drawHistory(false)
            if (!open) turnViews[id]?.second?.findViewWithTag<View>(head.tag)?.let(::scrollToExpansion)
        }
        card.addView(head)
        if (open) {
            card.addView(View(this).apply { setBackgroundColor(C.LINE) }, ui.lp(MATCH, 1))
            // Readable progress: thoughts and messages stay visible; consecutive actions (commands,
            // file reads/edits, tools) collapse into one line that expands on tap.
            val visible = steps.filterIndexed { i, step ->
                // Drop repeated thoughts (the same reasoning is often recorded twice: partial + final).
                !(step.str("type") == "reasoning" && i > 0 && reasoningText(steps[i - 1]) == reasoningText(step) && reasoningText(step).isNotBlank())
            }
            // All actions of the turn in ONE expandable line at the top; thoughts and updates follow in order.
            val actions = visible.filter { it.str("type") !in setOf("reasoning", "agentMessage", "userMessage") }
            if (actions.isNotEmpty()) card.addView(actionGroup(id, if (!busy && hasFinal) 1 else 0, actions, busy && visible.lastOrNull()?.let { it.str("type") !in setOf("reasoning", "agentMessage", "userMessage") } == true))
            val messages = visible.filter { it.str("type") in setOf("reasoning", "agentMessage", "userMessage") }
            if (!busy && hasFinal && messages.isNotEmpty()) card.addView(messageGroup(id, messages))
            else messages.forEach { step -> card.addView(if (step.str("type") == "reasoning") thoughtRow(step) else stepRow(step, false)) }
            if (busy && steps.isEmpty()) card.addView(ui.text("Preparando…", 12.5f, C.TX3).apply { setPadding(dp(12), dp(10), dp(12), dp(12)) })
        }
        sink.addView(card, ui.lp(bottom = 12))
    }

    private val openGroups = HashSet<String>()

    /** Completed turns keep updates, orientations and thoughts together, in their original order. */
    private fun messageGroup(turnId: String, items: List<JSONObject>): View {
        val key = "$turnId:messages"
        val wrap = ui.column()
        val head = ui.row().apply { setPadding(dp(12), dp(10), dp(12), dp(10)) }
        head.addView(ui.text("💬", 14f), ui.lp(WRAP, WRAP, end = 10))
        head.addView(ui.text("Mensagens e pensamentos · ${items.size}", 13f, C.TX), ui.lp(0, WRAP, 1f))
        val arrow = ui.text(if (key in openGroups) "▴" else "▾", 12f, C.TX3)
        head.addView(arrow)
        val list = ui.column().apply { visibility = if (key in openGroups) View.VISIBLE else View.GONE }
        items.forEach { step -> list.addView(if (step.str("type") == "reasoning") thoughtRow(step) else stepRow(step, false)) }
        head.setOnClickListener {
            val showing = list.visibility == View.VISIBLE
            list.visibility = if (showing) View.GONE else View.VISIBLE
            arrow.text = if (showing) "▾" else "▴"
            if (showing) openGroups.remove(key) else {
                openGroups.add(key)
                scrollToExpansion(head)
            }
        }
        wrap.addView(head); wrap.addView(list)
        return wrap
    }

    private fun reasoningText(item: JSONObject): String {
        fun summaryPart(part: Any?): String = when (part) {
            is String -> part.trim()
            is JSONObject -> part.str("text").trim()
            else -> ""
        }
        val summary = when (val value = item.opt("summary")) {
            is JSONArray -> (0 until value.length()).map { summaryPart(value.opt(it)) }
                .filter { it.isNotBlank() }.joinToString("\n")
            else -> summaryPart(value)
        }
        return summary.ifBlank { item.str("text").trim() }
    }

    /** A thought: light text with a small marker (no check box), kept readable but not loud. */
    private fun thoughtRow(item: JSONObject): View {
        val box = ui.row().apply { gravity = Gravity.TOP; setPadding(dp(14), dp(6), dp(12), dp(6)) }
        box.addView(ui.text("💭", 12f), ui.lp(WRAP, WRAP, end = 8))
        box.addView(ui.text(reasoningText(item), 12.5f, C.TX2).apply {
            maxLines = 4
            ellipsize = android.text.TextUtils.TruncateAt.END
            setOnClickListener {
                val opening = maxLines == 4
                maxLines = if (opening) Int.MAX_VALUE else 4
                if (opening) scrollToExpansion(box)
            }
        }, ui.lp(0, WRAP, 1f))
        return box
    }

    /** Consecutive actions as one line ("✓ 6 ações · 4 leituras, 2 comandos ▾"); tap to see each one. */
    private fun actionGroup(turnId: String, index: Int, items: List<JSONObject>, current: Boolean): View {
        val key = "$turnId:$index"
        val wrap = ui.column()
        val kinds = items.groupingBy { actionKind(it) }.eachCount().entries.sortedByDescending { it.value }
            .joinToString(", ") { (k, n) -> "$n ${if (n == 1) k.first else k.second}" }
        val failed = items.count { it.str("status") in setOf("failed", "declined") || (it.has("exitCode") && it.optInt("exitCode", 0) != 0) }
        val head = ui.row().apply { setPadding(dp(12), dp(8), dp(12), dp(8)) }
        head.addView(ui.text(if (current) "●" else if (failed > 0) "!" else "✓", 11f, if (current) C.LAV else if (failed > 0) C.AMBER else C.GREEN, bold = true).apply {
            gravity = Gravity.CENTER
            background = ui.shape(if (current) 0xff1c1f3a.toInt() else if (failed > 0) 0xff2c2415.toInt() else 0xff11281e.toInt(), 7, 1, if (current) 0xff3d4383.toInt() else if (failed > 0) 0xff6b5420.toInt() else 0xff21513b.toInt())
            if (current) pulse(this)
        }, ui.lp(dp(22), dp(22), end = 10))
        val texts = ui.column()
        texts.addView(ui.text("${items.size} aç${if (items.size == 1) "ão" else "ões"} · $kinds${if (failed > 0) " · $failed com erro" else ""}", 13f, C.TX))
        if (current) items.last().let { last -> texts.addView(ui.text(actionTitle(last), 11.5f, C.TX3).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 2)) }
        head.addView(texts, ui.lp(0, WRAP, 1f))
        val arrow = ui.text(if (key in openGroups) "▴" else "▾", 12f, C.TX3)
        head.addView(arrow)
        val list = ui.column().apply { visibility = if (key in openGroups) View.VISIBLE else View.GONE; setPadding(dp(18), 0, 0, dp(4)) }
        items.forEachIndexed { i, item -> list.addView(stepRow(item, current && i == items.lastIndex)) }
        head.setOnClickListener {
            val showing = list.visibility == View.VISIBLE
            list.visibility = if (showing) View.GONE else View.VISIBLE
            arrow.text = if (showing) "▾" else "▴"
            if (showing) openGroups.remove(key) else {
                openGroups.add(key)
                scrollToExpansion(head)
            }
        }
        wrap.addView(head); wrap.addView(list)
        return wrap
    }

    private fun actionKind(item: JSONObject): Pair<String, String> = when (item.str("type")) {
        "commandExecution" -> "comando" to "comandos"
        "fileChange" -> "edição" to "edições"
        "webSearch" -> "pesquisa" to "pesquisas"
        "plan" -> "plano" to "planos"
        "mcpToolCall" -> when {
            item.str("tool").contains("read", true) || item.str("tool").equals("Read", true) -> "leitura" to "leituras"
            item.str("tool").contains("edit", true) || item.str("tool").contains("write", true) -> "edição" to "edições"
            item.str("tool").contains("search", true) || item.str("tool").contains("grep", true) || item.str("tool").contains("glob", true) -> "busca" to "buscas"
            else -> "ferramenta" to "ferramentas"
        }
        else -> "ação" to "ações"
    }

    private fun actionTitle(item: JSONObject) = when (item.str("type")) {
        "commandExecution" -> item.str("command").lines().firstOrNull().orEmpty()
        "fileChange" -> "Alterou " + item.optJSONArray("changes").objects().joinToString(", ") { it.str("path").substringAfterLast('/') }
        "webSearch" -> "Pesquisou: " + item.str("query")
        "mcpToolCall" -> toolTitle(item.str("tool"))
        else -> item.str("type")
    }

    private fun stepRow(item: JSONObject, current: Boolean): View {
        val type = item.str("type")
        if (type == "userMessage") {
            val text = item.optJSONArray("content").objects().filter { it.str("type") == "text" }.joinToString("\n") { it.str("text") }
            val wrap = ui.column().apply { setPadding(dp(12), dp(6), dp(12), dp(6)) }
            val bubble = ui.card(C.BLUE, C.BLUE_LINE, 12, 10)
            bubble.addView(ui.text("Sua orientação", 11.5f, 0xffb5c7ff.toInt(), bold = true), ui.lp(bottom = 5))
            bubble.addView(ui.text(text.ifBlank { "Orientação com anexo" }, 14f, C.TX).apply { setTextIsSelectable(true) })
            wrap.addView(bubble); return wrap
        }
        if (type == "agentMessage") {
            val wrap = ui.column().apply { setPadding(dp(12), dp(6), dp(12), dp(6)) }
            val card = ui.card(0xff1c2030.toInt(), 0xff303956.toInt(), 12, 10)
            val createdAt = item.optDouble("createdAt", 0.0)
            val time = if (createdAt.isFinite() && createdAt > 0) " · ${messageTime(createdAt)}" else ""
            card.addView(ui.text("Atualização do assistente$time", 11.5f, C.LAV, bold = true), ui.lp(bottom = 5))
            md.render(item.str("text"), card)
            wrap.addView(card); return wrap
        }
        val failed = item.str("status") in setOf("failed", "declined") || (item.has("exitCode") && item.optInt("exitCode", 0) != 0)
        val (title, detail, output) = when (type) {
            "userMessage" -> Triple("Sua orientação", item.optJSONArray("content").objects().filter { it.str("type") == "text" }.joinToString("\n") { it.str("text") }, null)
            "commandExecution" -> Triple("Executou comando", item.str("command"), item.opt("aggregatedOutput"))
            "fileChange" -> Triple("Alterou arquivos", item.optJSONArray("changes").objects().joinToString(", ") { it.str("path").substringAfterLast('/') }, item.opt("changes"))
            "webSearch" -> Triple("Pesquisou na web", item.str("query"), null)
            "mcpToolCall" -> Triple(toolTitle(item.str("tool")), item.str("server").ifBlank { "" }, item.opt("result") ?: item.opt("error"))
            "reasoning" -> Triple("Analisou", (item.optJSONArray("summary").strings().joinToString(" ")).take(140), null)
            "plan" -> Triple("Atualizou o plano", "", item.opt("text"))
            "agentMessage" -> Triple("Comentou", item.str("text").take(160), null)
            else -> Triple(type, "", null)
        }
        val box = ui.row().apply { gravity = Gravity.TOP; setPadding(dp(12), dp(8), dp(12), dp(8)) }
        box.addView(ui.text(if (current) "●" else if (failed) "✕" else "✓", 11f, if (current) C.LAV else if (failed) C.RED else C.GREEN, bold = true).apply {
            gravity = Gravity.CENTER
            background = ui.shape(if (current) 0xff1c1f3a.toInt() else if (failed) 0xff2c1515.toInt() else 0xff11281e.toInt(), 7, 1, if (current) 0xff3d4383.toInt() else if (failed) 0xff6b2a2a.toInt() else 0xff21513b.toInt())
        }, ui.lp(dp(22), dp(22), end = 10))
        val texts = ui.column()
        texts.addView(ui.text(title, 13f, if (current) C.TX else C.TX))
        val detailView = if (detail.isNotBlank()) ui.text(detail, 11.5f, 0xffc9cfdb.toInt(), mono = type == "commandExecution").apply {
            maxLines = if (type == "commandExecution") 1 else 3; ellipsize = android.text.TextUtils.TruncateAt.END
            if (type == "commandExecution") { background = ui.shape(0xff1d2128.toInt(), 6); setPadding(dp(6), dp(2), dp(6), dp(2)) }
        } else null
        if (detailView != null) texts.addView(detailView, ui.lp(WRAP, WRAP, top = 3))
        val outputText = when (output) { null, JSONObject.NULL -> ""; is JSONObject -> output.toString(2); is JSONArray -> output.toString(2); else -> output.toString() }.take(6000)
        if (outputText.isNotBlank()) {
            val out = ui.text(outputText, 11.5f, C.TX2, mono = true).apply {
                visibility = View.GONE; setTextIsSelectable(true); background = ui.shape(0xff101113.toInt(), 8); setPadding(dp(8), dp(6), dp(8), dp(6))
            }
            texts.addView(out, ui.lp(top = 6))
            box.setOnClickListener {
                val opening = out.visibility != View.VISIBLE
                out.visibility = if (opening) View.VISIBLE else View.GONE
                if (type == "commandExecution") {
                    detailView?.maxLines = if (opening) Int.MAX_VALUE else 1
                    detailView?.ellipsize = if (opening) null else android.text.TextUtils.TruncateAt.END
                }
                if (opening) scrollToExpansion(box)
            }
        } else if (type == "commandExecution" && detailView != null) {
            box.setOnClickListener {
                val opening = detailView.maxLines == 1
                detailView.maxLines = if (opening) Int.MAX_VALUE else 1
                detailView.ellipsize = if (opening) null else android.text.TextUtils.TruncateAt.END
                if (opening) scrollToExpansion(box)
            }
        }
        box.addView(texts, ui.lp(0, WRAP, 1f))
        return box
    }
    private fun toolTitle(tool: String) = when {
        tool.equals("Read", true) -> "Leu arquivo"; tool.equals("Write", true) -> "Escreveu arquivo"; tool.equals("Edit", true) -> "Editou arquivo"
        tool.equals("Grep", true) || tool.equals("Glob", true) -> "Buscou no código"; tool.startsWith("mcp__") -> "Integração · ${tool.substringAfterLast("__")}"
        else -> "Ferramenta · $tool"
    }

    private fun stopNotice(turn: JSONObject, user: JSONObject?) {
        val status = turn.str("status")
        val prompt = user?.optJSONArray("content").objects().filter { it.str("type") == "text" }.joinToString("\n") { it.str("text") }.trim()
        val card = ui.row().apply {
            background = ui.shape(if (status == "failed") 0xff211515.toInt() else 0xff1f1a15.toInt(), 12, 1, if (status == "failed") 0xff5a2c2c.toInt() else 0xff4a3a2a.toInt())
            setPadding(dp(12), dp(10), dp(10), dp(10))
        }
        val texts = ui.column()
        texts.addView(ui.text(if (status == "failed") "Falhou antes de responder" else "Interrompida antes de responder", 13f, if (status == "failed") 0xffff9c9c.toInt() else 0xfff2c88a.toInt(), bold = true))
        val reason = turn.optJSONObject("error")?.str("message").orEmpty()
        texts.addView(ui.text(reason.ifBlank { if (status == "failed") "A conta não devolveu resposta." else "A execução foi encerrada (parada manual ou reinício do serviço). Nada foi executado." }, 12f, C.TX2), ui.lp(top = 2))
        card.addView(texts, ui.lp(0, WRAP, 1f, end = 8))
        if (prompt.isNotEmpty()) card.addView(ui.action("Reenviar") { composer.setText(prompt); composer.setSelection(prompt.length); composer.requestFocus() }, ui.lp(WRAP, dp(38)))
        sink.addView(card, ui.lp(bottom = 14))
    }

    /** Same rule as the web: a question ending in "?" followed only by 2–6 list options. */
    private fun decision(text: String): Pair<String, List<String>>? {
        val lines = text.trim().lines()
        val option = Regex("^\\s*(?:[-*+]\\s+|\\d+[.)]\\s+)(?:\\[[ xX]]\\s*)?(.+?)\\s*$")
        val first = lines.indexOfFirst { option.matches(it) }
        if (first < 1) return null
        val question = lines.take(first).joinToString("\n").trim()
        if (!question.endsWith("?")) return null
        val options = mutableListOf<String>()
        for (line in lines.drop(first)) {
            if (line.isBlank()) continue
            val m = option.find(line) ?: return null
            options += m.groupValues[1].trim().ifEmpty { return null }
        }
        return if (options.size in 2..6) question to options else null
    }

    private fun decisionCard(d: Pair<String, List<String>>) {
        val card = ui.card(0xff161a26.toInt(), 0xff33406a.toInt(), 14, 12)
        card.addView(ui.caption("Escolha uma resposta"), ui.lp(bottom = 8))
        for (option in d.second) card.addView(ui.action(option) { composer.setText(option); submit() }.apply { gravity = Gravity.CENTER_VERTICAL or Gravity.START; setPadding(dp(14), dp(10), dp(14), dp(10)) }, ui.lp(top = 4))
        sink.addView(card, ui.lp(bottom = 14))
    }

    private fun turnBody(text: String): JSONObject {
        val body = obj("text" to text, "accountId" to accountId)
        if (threadId.isNotEmpty()) body.put("threadId", threadId) else if (newCwd.isNotEmpty()) body.put("cwd", newCwd)
        val modelToSend = model.ifBlank {
            if (threadId.isEmpty() && accountId == "codex") catalogModel(accountId)?.str("id").orEmpty() else ""
        }
        if (modelToSend.isNotEmpty()) body.put("model", modelToSend)
        val effortToSend = effort.ifBlank {
            if (model.isEmpty() && modelToSend.isNotEmpty()) account()?.str("effort").orEmpty() else ""
        }
        if (effortToSend.isNotEmpty()) body.put("effort", effortToSend)
        return body
    }

    private fun submit() {
        if (threadId.isEmpty() && voiceConversation?.sending == true) {
            ui.toast("Aguarde o primeiro envio por voz terminar.")
            return
        }
        if (sendingMessage) { ui.toast("Aguarde o envio terminar."); return }
        val text = composer.text.toString().trim()
        if (text.isEmpty() && attachments.isEmpty()) return
        if (voiceStage == 3 && draftKey() == voiceThreadKey) stopRefine(null)
        val body = turnBody(text)
        val sending = attachments.toList()
        if (sending.isNotEmpty()) {
            body.put("images", JSONArray(sending.filter { it.image }.map { obj("name" to it.name, "mime" to it.mime, "data" to it.data) }))
            body.put("files", JSONArray(sending.filter { !it.image }.map { obj("name" to it.name, "mime" to it.mime, "data" to it.data) }))
        }
        val sendingThread = threadId
        if (sendingThread.isEmpty()) stopVoiceConversation()
        val draftKey = draftKey(sendingThread)
        composer.isEnabled = false
        sendingMessage = true
        if (threadId.isNotEmpty()) showPendingMessage(text, sending.size)
        request({ api.call("/api/turn", body) }, onError = { sendingMessage = false; clearPendingMessage(); if (tab == TAB_CHAT && threadId == sendingThread) composer.isEnabled = true; ui.toast(it) }, scoped = false) {
            sendingMessage = false
            if (prefs.getString(draftKey, "")?.trim() == text) prefs.edit().remove(draftKey).apply()
            if (tab == TAB_CHAT && threadId == sendingThread) {
                composer.isEnabled = true
                if (composer.text.toString().trim() == text) composer.text.clear()
            scrollToLatest()
            }
            attachments.removeAll(sending); if (tab == TAB_CHAT && threadId == sendingThread) drawAttachments()
            val created = it.str("threadId")
            if (created.isNotBlank() && threadId == sendingThread && created != threadId) { threadId = created; newCwd = ""; rememberThreadSelection(created); saveThread() }
            if (it.optBoolean("queued") || threadId != sendingThread) clearPendingMessage() else pendingConfirmed = true
            if (it.optBoolean("queued")) ui.toast("Mensagem na fila: entra quando a resposta atual terminar.")
            if (tab == TAB_CHAT && (threadId == sendingThread || threadId == created)) { readHistory(); readQueue() }
        }
    }

    /** Guidance for the running answer — text AND attachments (images/files) go together. */
    private fun steer() {
        val text = composer.text.toString().trim()
        val sending = attachments.toList()
        if ((text.isEmpty() && sending.isEmpty()) || threadId.isEmpty()) return
        val body = obj("text" to text)
        if (sending.isNotEmpty()) {
            body.put("images", JSONArray(sending.filter { it.image }.map { obj("name" to it.name, "mime" to it.mime, "data" to it.data) }))
            body.put("files", JSONArray(sending.filter { !it.image }.map { obj("name" to it.name, "mime" to it.mime, "data" to it.data) }))
        }
        request({ api.call("/api/threads/${enc(threadId)}/steer", body) }) {
            composer.text.clear(); attachments.removeAll(sending); drawAttachments()
            ui.toast(if (sending.isEmpty()) "Orientação enviada à execução atual." else "Orientação enviada com ${sending.size} anexo${if (sending.size > 1) "s" else ""}.")
            readHistory(silent = true)
        }
    }

    private fun interrupt() {
        if (threadId.isEmpty()) return
        HDialog(this).setTitle("Parar a execução?").setMessage("O agente para no ponto em que está. O que já foi feito continua feito.")
            .setPositiveButton("Parar") { _, _ -> request({ api.call("/api/threads/${enc(threadId)}/interrupt", JSONObject()) }) { readHistory() } }
            .setNegativeButton("Continuar", null).show()
    }

    private fun menuOption(body: LinearLayout, title: String, note: String, action: () -> Unit) {
        val card = ui.card(C.CARD, C.LINE, 14, 12)
        card.addView(ui.text(title, 14f, C.TX, bold = true))
        card.addView(ui.text(note, 12f, C.TX3), ui.lp(top = 3))
        card.setOnClickListener { action() }
        body.addView(card, ui.lp(bottom = 8))
    }

    private fun threadMenu() {
        if (threadId.isEmpty()) return
        val id = threadId
        ui.sheet("Opções da conversa") { body, dialog ->
            menuOption(body, "Renomear", "Alterar o título desta conversa") { dialog.dismiss(); renameThread(id, threadTitle) { threadTitle = it; saveThread(); show(TAB_CHAT) } }
            menuOption(body, "Atualizar", "Recarregar mensagens e fila") { dialog.dismiss(); rendered = ""; readHistory(); readQueue(); readContext() }
            menuOption(body, "Abrir no Web Harness", "Continuar esta conversa no navegador") { dialog.dismiss(); openLink("$BASE/#thread=$id") }
            val pinned = id in pinnedIds
            menuOption(body, if (pinned) "Desafixar" else "Fixar", if (pinned) "Tirar da seção Fixadas" else "Manter no topo, na seção Fixadas") { dialog.dismiss(); setPinned(id, !pinned) }
            menuOption(body, "Copiar última resposta", "Texto da resposta mais recente") {
                dialog.dismiss()
                allTurns().flatMap { it.optJSONArray("items").objects() }.lastOrNull { it.str("type") == "agentMessage" && it.str("text").isNotBlank() }?.let { copyText(it.str("text")) } ?: ui.toast("Ainda não há resposta para copiar.")
            }
            menuOption(body, "Arquivar", "Retirar da lista de conversas recentes") {
                dialog.dismiss()
                HDialog(this).setTitle("Arquivar conversa?").setMessage("Você poderá encontrá-la em conversas arquivadas.")
                    .setPositiveButton("Arquivar") { _, _ -> request({ api.call("/api/threads/${enc(id)}/archive", JSONObject()) }) { ui.toast("Conversa arquivada."); if (threadId == id) { threadId = ""; threadTitle = ""; saveThread(); show(TAB_PROJECTS) } } }
                    .setNegativeButton("Cancelar", null).show()
            }
            menuOption(body, "Excluir", "Apagar a conversa de vez") { dialog.dismiss(); deleteThread(id, threadTitle) }
        }
    }

    private val pinnedIds = mutableSetOf<String>()
    private val PINNED_SECTION = "01984de2-8f74-7c91-a3b2-5c5e937cf318"
    private fun isPinned(t: JSONObject) = t.optJSONObject("section")?.str("id") == PINNED_SECTION

    private fun setPinned(id: String, pinned: Boolean) = request({ api.call("/api/threads/${enc(id)}/pin", obj("pinned" to pinned)) }) {
        if (pinned) pinnedIds += id else pinnedIds -= id
        ui.toast(if (pinned) "Conversa fixada." else "Conversa desafixada.")
        if (tab == TAB_PROJECTS) show(TAB_PROJECTS)
    }

    private fun deleteThread(id: String, title: String) {
        HDialog(this).setTitle("Excluir conversa?").setMessage("\"${title.take(80)}\" e as mensagens dela serão apagadas. Não dá para desfazer.")
            .setPositiveButton("Excluir") { _, _ ->
                request({ api.call("/api/threads/${enc(id)}/delete", method = "DELETE") }) {
                    ui.toast("Conversa excluída.")
                    pinnedIds -= id
                    if (threadId == id) { threadId = ""; threadTitle = ""; saveThread() }
                    show(TAB_PROJECTS)
                }
            }.setNegativeButton("Cancelar", null).show()
    }

    private fun copyText(text: String) {
        (getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager).setPrimaryClip(android.content.ClipData.newPlainText("Codex Harness", text))
        if (Build.VERSION.SDK_INT < 33) ui.toast("Copiado.")
    }

    private fun renameThread(id: String, current: String, done: (String) -> Unit) {
        val input = ui.field("Nome da conversa").apply { setText(current) }
        HDialog(this).setTitle("Renomear").setView(FrameLayout(this).apply { setPadding(dp(20), dp(8), dp(20), 0); addView(input) })
            .setPositiveButton("Salvar") { _, _ ->
                val name = input.text.toString().trim()
                if (name.isNotEmpty()) request({ api.call("/api/threads/${enc(id)}/rename", obj("name" to name)) }) { done(name) }
            }.setNegativeButton("Cancelar", null).show()
    }

    /** Ajustes: account, model and effort for the next messages. */
    private fun settingsSheet() {
        if (accounts.isEmpty()) { loadAccounts { settingsSheet() }; return }
        ui.sheet("Ajustes da mensagem") { body, dialog ->
            val accountBox = ui.column()
            val modelsBox = ui.column()
            if (threadId.isNotEmpty() && !isLocal()) {
                body.addView(ui.caption("Permissões nesta conversa"), ui.lp(top = 6, bottom = 8))
                val accessChoices = ui.column(); body.addView(accessChoices)
                fun renderAccess() {
                    accessChoices.removeAllViews()
                    accessChoices.addView(ui.flow(listOf(
                        ui.choice("Pedir aprovação", accessMode == "manual") { changeAccess("manual", dialog) },
                        ui.choice("Automático", accessMode == "automatic") { changeAccess("automatic", dialog) }
                    )))
                    accessChoices.addView(ui.text((if (accessMode.isEmpty()) "O servidor não informou o modo atual." else "Modo atual: ${if (accessMode == "automatic") "Automático" else "Pedir aprovação"}") + if (isLocal()) "\nPara contas secundárias, pedidos interativos podem ser recusados pelo servidor." else "", 11.5f, C.TX3), ui.lp(top = 4))
                }
                renderAccess()
            }
            body.addView(ui.caption("Conta"), ui.lp(top = 12, bottom = 8))
            body.addView(accountBox)
            body.addView(ui.caption("Modelo"), ui.lp(top = 16, bottom = 8))
            body.addView(modelsBox)
            var catalogVersion = 0
            lateinit var refreshAccounts: () -> Unit
            lateinit var loadModels: () -> Unit
            refreshAccounts = {
                accountBox.removeAllViews()
                accountBox.addView(ui.flow(accounts.filter { it.optBoolean("enabled") }.map { acc ->
                    val label = acc.str("label") + if (!acc.optBoolean("available")) " · ${acc.str("unavailableReason").ifBlank { "indisponível" }}" else ""
                    ui.choice(label, acc.str("id") == accountId) {
                        if (accountId != acc.str("id")) { accountId = acc.str("id"); model = ""; effort = ""; saveSelection(); refreshAccounts(); loadModels(); updateLive() }
                    }
                }))
            }
            loadModels = {
                val requestedAccount = accountId
                val version = ++catalogVersion
                modelsBox.removeAllViews(); modelsBox.addView(ui.text("Carregando modelos…", 13f, C.TX3))
                request({ api.call("/api/accounts/${enc(requestedAccount)}/models") }, onError = { if (version == catalogVersion && dialog.isShowing) { modelsBox.removeAllViews(); modelsBox.addView(ui.text("Não consegui listar os modelos: $it", 12.5f, C.TX3)) } }) { catalog ->
                    if (version == catalogVersion && dialog.isShowing) {
                        val models = catalog.optJSONArray("models").objects()
                        modelCatalogs[requestedAccount] = models
                        updateLive()
                        lateinit var renderModels: () -> Unit
                        renderModels = {
                            modelsBox.removeAllViews()
                            val selected = catalogModel(requestedAccount, model)
                            val defaultName = modelName(requestedAccount, "")
                            val defaultLabel = if (defaultName.isBlank()) "Automático · modelo a confirmar" else "$defaultName (padrão)"
                            val chips = mutableListOf<View>(ui.choice(defaultLabel, model.isEmpty()) { model = ""; effort = ""; saveSelection(); renderModels(); updateLive() })
                            models.filter { it.str("id") != selected?.str("id") || model.isNotEmpty() }
                                .filter { it.str("id") != "default" }
                                .forEach { m -> chips += ui.choice(m.str("label").ifBlank { m.str("id") }, m.str("id") == model) { model = m.str("id"); effort = m.str("defaultEffort"); saveSelection(); renderModels(); updateLive() } }
                            modelsBox.addView(ui.flow(chips))
                            val efforts = selected?.optJSONArray("efforts").strings()
                            if (efforts.isNotEmpty()) {
                                modelsBox.addView(ui.caption("Esforço"), ui.lp(top = 16, bottom = 8))
                                modelsBox.addView(ui.flow(efforts.map { e -> ui.choice(effortName(e), e == effort.ifEmpty { if (model.isEmpty()) account()?.str("effort").orEmpty() else "" }.ifEmpty { selected?.str("defaultEffort").orEmpty() }) { effort = e; saveSelection(); renderModels(); updateLive() } }))
                            }
                            catalog.str("note").takeIf { it.isNotBlank() }?.let { modelsBox.addView(ui.text(it, 11.5f, C.TX3), ui.lp(top = 12)) }
                        }
                        renderModels()
                    }
                }
            }
            refreshAccounts(); loadModels()
            val auto = ui.row().apply { setPadding(0, dp(14), 0, 0) }
            val autoTexts = ui.column(); autoTexts.addView(ui.text("Enviar áudio direto", 13.5f))
            val description = ui.text("", 11.5f, C.TX3); autoTexts.addView(description)
            auto.addView(autoTexts, ui.lp(0, WRAP, 1f))
            val toggle = Switch(this).apply { isChecked = prefs.getBoolean("voiceAutoSend", false); contentDescription = "Enviar áudio direto" }
            fun updateDescription(on: Boolean) { description.text = if (on) "Ligado: envia o texto após a transcrição" else "Desligado: revise o texto transcrito antes de enviar" }
            updateDescription(toggle.isChecked)
            toggle.setOnCheckedChangeListener { _, on -> prefs.edit().putBoolean("voiceAutoSend", on).apply(); updateDescription(on) }
            autoTexts.setOnClickListener { toggle.isChecked = !toggle.isChecked }
            auto.addView(toggle); body.addView(auto)
            body.addView(ui.action("Pronto", primary = true) { dialog.dismiss() }, ui.lp(MATCH, dp(46), top = 18))
        }
    }

    // ───────────────────────── Voice ─────────────────────────

    // ───────────────────────── Server voice (Whisper, streaming) ─────────────────────────
    // While you talk, the phone sends chunks cut at pauses; the server shows a fast transcript
    // (small model) and then replaces it with an accurate one (large-v3-turbo).

    private var streamer: VoiceStreamer? = null
    private val voiceUpload = Executors.newSingleThreadExecutor()
    private class VoiceUploadSession {
        @Volatile var id = ""
        @Volatile var error = ""
        @Volatile var closed = false
    }
    private var voiceUploadSession: VoiceUploadSession? = null
    private var voiceStage = 0 // 0 idle · 1 recording · 2 finishing (live text) · 3 refining
    private var voiceHoldMode = false
    private var voiceBaseText = ""
    private var voiceLastComposite = ""
    private var voiceEdited = false
    private var voiceAutoSendPending = false
    private var voiceThreadKey = ""
    private var voiceStageSince = 0L
    private var voicePollBusy = false
    private var voiceHint = ""
    private var composerBox: LinearLayout? = null
    private var listenDone: TextView? = null
    private var listenSpinner: ProgressBar? = null
    private var listenSendNow: TextView? = null
    private var serverVoiceHasText = false
    private var shimmer: ShimmerBorder? = null

    /** Offer immediate sending as soon as the composer has dictated text. */
    private fun setFinishing(on: Boolean) {
        listenDone?.apply { isEnabled = !on; visibility = if (on) View.GONE else View.VISIBLE }
        val readyToSend = on && if (recognizer != null) dictationHeard.isNotBlank() else serverVoiceHasText
        listenSendNow?.visibility = if (readyToSend) View.VISIBLE else View.GONE
        listenSpinner?.visibility = if (on && !readyToSend) View.VISIBLE else View.GONE
    }

    private fun sendCurrentDictation() {
        if (tab != TAB_CHAT || sendingMessage || composer.text.isBlank()) return
        when {
            dictationFinishing && dictationHeard.isNotBlank() && draftKey() == liveDictationDraft -> closeListenBar()
            voiceStage == 2 && serverVoiceHasText && draftKey() == voiceThreadKey -> {
                streamer?.cancel()
                closeVoiceSession()
                endServerVoice()
            }
            else -> return
        }
        sentByVoice = threadId.ifEmpty { "new" }
        haptic()
        submit()
    }

    /** Moving gradient around the composer while the accurate transcript is on its way. */
    private fun setShimmer(on: Boolean) {
        val box = composerBox ?: return
        if (on) {
            val s = shimmer ?: ShimmerBorder(dp(22).toFloat(), dp(2).toFloat()).also { shimmer = it }
            box.foreground = s; s.start()
        } else { shimmer?.stop(); box.foreground = null; shimmer = null }
    }

    private fun useGoogleVoice() = prefs.getString("voiceEngine", "server") == "google"
    private fun voiceActive() = recognizer != null || voiceStage in 1..2
    private fun startVoice(hold: Boolean) = if (useGoogleVoice()) startLiveDictation(hold) else startServerVoice(hold)
    private fun finishVoice() = if (recognizer != null) finishLiveDictation() else finishServerVoice()
    private fun cancelVoice() = if (recognizer != null) cancelLiveDictation() else cancelServerVoice()

    // ── Instant on-screen preview while recording (Android 13+): the phone's recognizer reads the
    //    same audio we send to Whisper, through a pipe, so both work from one microphone. ──
    private var previewRecognizer: android.speech.SpeechRecognizer? = null
    private var previewOut: java.io.OutputStream? = null
    private var previewCommitted = ""
    private var previewPartial = ""
    @Volatile private var previewAlive = false
    @Volatile private var previewHealthy = false

    private fun previewText() = listOf(previewCommitted, previewPartial).filter { it.isNotBlank() }.joinToString(" ").trim()

    private fun startPreview() {
        previewCommitted = ""; previewPartial = ""; previewHealthy = false
        if (Build.VERSION.SDK_INT < 33 || !prefs.getBoolean("voicePreview", true)) return
        runCatching {
            val onDevice = Build.VERSION.SDK_INT >= 33 && android.speech.SpeechRecognizer.isOnDeviceRecognitionAvailable(this)
            val recognizer = if (onDevice) android.speech.SpeechRecognizer.createOnDeviceSpeechRecognizer(this)
                else if (android.speech.SpeechRecognizer.isRecognitionAvailable(this)) android.speech.SpeechRecognizer.createSpeechRecognizer(this) else return
            val pipe = android.os.ParcelFileDescriptor.createPipe()
            previewOut = android.os.ParcelFileDescriptor.AutoCloseOutputStream(pipe[1])
            previewAlive = true; previewHealthy = true
            recognizer.setRecognitionListener(object : android.speech.RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {}
                override fun onBeginningOfSpeech() {}
                override fun onRmsChanged(rmsdB: Float) {}
                override fun onBufferReceived(buffer: ByteArray?) {}
                override fun onEndOfSpeech() {}
                override fun onPartialResults(partial: Bundle?) {
                    if (previewRecognizer !== recognizer) return
                    previewPartial = partial?.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                    showPreview()
                }
                override fun onSegmentResults(segment: Bundle) {
                    if (previewRecognizer !== recognizer) return
                    val text = segment.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                    if (text.isNotBlank()) previewCommitted = listOf(previewCommitted, text).filter { it.isNotBlank() }.joinToString(" ")
                    previewPartial = ""; showPreview()
                }
                override fun onResults(results: Bundle?) {
                    if (previewRecognizer !== recognizer) return
                    if (voiceStage == 1) previewHealthy = false // the phone recognizer ended while the user is still talking
                    val text = results?.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                    if (text.isNotBlank() && !previewText().endsWith(text)) { previewCommitted = listOf(previewCommitted, text).filter { it.isNotBlank() }.joinToString(" ") }
                    previewPartial = ""; showPreview()
                }
                override fun onEndOfSegmentedSession() { if (previewRecognizer === recognizer) { if (voiceStage == 1) previewHealthy = false; previewAlive = false } }
                override fun onError(error: Int) { onEndOfSegmentedSession() } // Whisper keeps working; only the preview stops
                override fun onEvent(eventType: Int, params: Bundle?) {}
            })
            val intent = Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE, "pt-BR")
                putExtra(android.speech.RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(android.speech.RecognizerIntent.EXTRA_AUDIO_SOURCE, pipe[0])
                putExtra(android.speech.RecognizerIntent.EXTRA_AUDIO_SOURCE_CHANNEL_COUNT, 1)
                putExtra(android.speech.RecognizerIntent.EXTRA_AUDIO_SOURCE_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT)
                putExtra(android.speech.RecognizerIntent.EXTRA_AUDIO_SOURCE_SAMPLING_RATE, VoiceStreamer.RATE)
                putExtra(android.speech.RecognizerIntent.EXTRA_SEGMENTED_SESSION, android.speech.RecognizerIntent.EXTRA_AUDIO_SOURCE)
            }
            previewRecognizer = recognizer
            recognizer.startListening(intent)
        }.onFailure { stopPreview() }
    }

    /** Called from the recording thread with each 100 ms frame. */
    private fun feedPreview(bytes: ByteArray) {
        val out = previewOut ?: return
        if (!previewAlive) return
        try { out.write(bytes) } catch (_: Exception) { previewAlive = false }
    }

    private fun showPreview() {
        if (voiceStage != 1) return
        val text = previewText()
        if (text.isNotBlank() && previewHealthy) { putVoiceText(text); listenLabel.text = "“${text.takeLast(60)}”" }
    }

    private fun stopPreview() {
        previewAlive = false
        runCatching { previewOut?.close() }; previewOut = null
        previewRecognizer?.let { r -> clock.postDelayed({ runCatching { r.destroy() } }, 1500) }
        previewRecognizer = null
    }

    private class SpokenTurn(val text: String, val existingTurns: Set<String>) {
        var id = ""
    }

    private class VoiceConversation(var draft: String) {
        @Volatile var ended = false
        var transcribing = false
        var sending = false
        var speaking = false
        var paused = false
        var sendCapture = false
        var caption = ""
        var sentAt = 0L
        var progressAt = 0L
        var progressKey = ""
        var job: BgJob? = null
        var request: java.util.concurrent.Future<*>? = null
        val waiting = mutableListOf<SpokenTurn>()
        val replies = ArrayDeque<String>()
        val handledTurns = LinkedHashSet<String>()
    }

    private var voiceConversation: VoiceConversation? = null
    private var conversationCapture: VoiceStreamer? = null
    private var conversationPermissionKey: String? = null
    private lateinit var conversationControls: LinearLayout
    private lateinit var conversationStart: TextView
    private var conversationStatus: TextView? = null
    private var conversationCaption: TextView? = null
    private var conversationWave: VoiceWave? = null
    private var conversationSend: TextView? = null
    private var conversationPause: TextView? = null
    private var conversationStop: TextView? = null
    private var conversationTitle: TextView? = null

    private var conversationCenter: TextView? = null
    private var conversationCenterLabel: TextView? = null
    private var conversationPauseLabel: TextView? = null
    private var conversationWho: TextView? = null

    /** Round control with a caption underneath. */
    private fun voiceControl(glyph: String, label: String, fill: Int, fg: Int, size: Int, onClick: () -> Unit): Triple<LinearLayout, TextView, TextView> {
        val column = ui.column().apply { gravity = Gravity.CENTER_HORIZONTAL }
        val button = ui.text(glyph, if (size >= 64) 24f else 19f, fg, bold = true).apply {
            gravity = Gravity.CENTER
            background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(fill) }
            contentDescription = label
            isClickable = true; isFocusable = true
            setOnClickListener {
                haptic()
                animate().scaleX(0.9f).scaleY(0.9f).setDuration(70).withEndAction { animate().scaleX(1f).scaleY(1f).setDuration(110).start() }.start()
                onClick()
            }
        }
        column.addView(button, ui.lp(dp(size), dp(size)))
        val caption = ui.text(label, 11.5f, C.TX3).apply { gravity = Gravity.CENTER; maxLines = 1 }
        column.addView(caption, ui.lp(WRAP, WRAP, top = 6))
        return Triple(column, button, caption)
    }

    /** Voice mode: a dedicated panel in place of the composer, with an orb, the state and round controls. */
    private fun drawVoiceConversation() {
        if (!::conversationControls.isInitialized || tab != TAB_CHAT) return
        val panel = conversationControls
        panel.removeAllViews()
        conversationStatus = null; conversationCaption = null; conversationWave = null
        conversationSend = null; conversationPause = null; conversationStop = null; conversationTitle = null
        conversationCenter = null; conversationCenterLabel = null; conversationPauseLabel = null; conversationWho = null
        val session = voiceConversation
        panel.visibility = if (session == null) View.GONE else View.VISIBLE
        composerBox?.visibility = if (session == null) View.VISIBLE else View.GONE
        if (session == null) return
        panel.background = android.graphics.drawable.GradientDrawable(
            android.graphics.drawable.GradientDrawable.Orientation.TOP_BOTTOM, intArrayOf(0xff1c2033.toInt(), C.PANEL)
        ).apply { cornerRadius = dp(28).toFloat(); setStroke(dp(1), C.LINE2) }
        panel.setPadding(dp(16), dp(12), dp(16), dp(14))
        panel.gravity = Gravity.CENTER_HORIZONTAL
        val head = ui.row()
        head.addView(ui.text("✦ Conversa por voz", 12.5f, C.LAV, bold = true), ui.lp(0, WRAP, 1f))
        conversationWho = ui.pill("", C.TX2)
        head.addView(conversationWho, ui.lp(WRAP, WRAP, end = 6))
        head.addView(ui.pill("⌨ Digitar", C.TX2).apply {
            setPadding(dp(10), dp(5), dp(10), dp(5)); contentDescription = "Encerrar voz e digitar"
            setOnClickListener { stopVoiceConversation(); composer.requestFocus() }
        })
        panel.addView(head, ui.lp())
        conversationWave = VoiceWave(this, C.LAV)
        panel.addView(conversationWave, ui.lp(dp(170), dp(170), top = 2))
        conversationStatus = ui.text("", 18f, C.TX, bold = true).apply {
            gravity = Gravity.CENTER; maxLines = 2; accessibilityLiveRegion = View.ACCESSIBILITY_LIVE_REGION_POLITE
        }
        panel.addView(conversationStatus, ui.lp())
        conversationCaption = ui.text("", 14f, C.TX2).apply {
            gravity = Gravity.CENTER; maxLines = 3; ellipsize = android.text.TextUtils.TruncateAt.END
        }
        panel.addView(conversationCaption, ui.lp(top = 6))
        val row = ui.row().apply { gravity = Gravity.CENTER; setPadding(0, dp(16), 0, 0) }
        val (pauseBox, pause, pauseLabel) = voiceControl("❚❚", "Pausar", C.CARD2, C.TX, 56) {
            session.paused = !session.paused
            if (session.paused) { conversationCapture?.cancel(); conversationCapture = null }
            updateVoiceConversation(); continueVoiceConversation(session)
        }
        conversationPause = pause; conversationPauseLabel = pauseLabel
        row.addView(pauseBox, ui.lp(0, WRAP, 1f))
        val (centerBox, center, centerLabel) = voiceControl("↑", "Enviar agora", C.LAV, C.LAV_DARK, 68) {
            if (session.speaking || session.replies.isNotEmpty()) interruptVoiceReply(session)
            else {
                val capture = conversationCapture ?: return@voiceControl
                if (!capture.active || capture.elapsedMs < 300) return@voiceControl
                session.sendCapture = true
                capture.stop()
            }
        }
        conversationCenter = center; conversationCenterLabel = centerLabel
        row.addView(centerBox, ui.lp(0, WRAP, 1f))
        val (endBox, _, _) = voiceControl("✕", "Encerrar", 0xff4a1f26.toInt(), 0xffff9c9c.toInt(), 56) { stopVoiceConversation() }
        row.addView(endBox, ui.lp(0, WRAP, 1f))
        panel.addView(row, ui.lp())
        updateVoiceConversation()
    }

    private fun updateVoiceConversation() {
        val session = voiceConversation ?: return
        val answerer = if (running()) currentAnswerer() else accountId
        val who = account(answerer)?.str("label").orEmpty().ifBlank { answerer.ifBlank { "Agente" } }
        val capture = conversationCapture
        val hearing = capture?.heardSpeech == true && !session.speaking
        conversationWho?.text = who
        val interrupt = session.speaking || session.replies.isNotEmpty()
        conversationCenter?.text = if (interrupt) "■" else "↑"
        conversationCenterLabel?.text = if (interrupt) "Interromper" else "Enviar agora"
        conversationCenter?.alpha = if (interrupt || capture != null) 1f else 0.4f
        conversationPause?.text = if (session.paused) "🎙" else "❚❚"
        conversationPauseLabel?.text = if (session.paused) "Retomar" else "Pausar"
        conversationWave?.mode = when {
            session.speaking -> VoiceWave.Mode.SPEAKING
            session.paused -> VoiceWave.Mode.IDLE
            session.transcribing || session.sending || running() -> VoiceWave.Mode.THINKING
            capture != null -> VoiceWave.Mode.LISTENING
            else -> VoiceWave.Mode.IDLE
        }
        conversationStatus?.text = when {
            session.speaking -> "Falando"
            hearing -> "Ouvindo você…"
            session.transcribing -> "Entendendo…"
            session.sending -> "Enviando…"
            session.paused -> "Microfone pausado"
            capture == null -> "Preparando microfone…"
            running() || session.waiting.isNotEmpty() -> "Trabalhando · pode falar"
            else -> "Pode falar"
        }
        if (session.speaking && session.caption.isBlank()) session.caption = "Fale para interromper"
        conversationCaption?.text = session.caption
        conversationCaption?.visibility = if (session.caption.isBlank()) View.GONE else View.VISIBLE
        maybeSpeakProgress(session)
    }

    private fun startVoiceConversation() {
        if (voiceConversation != null || tab != TAB_CHAT) return
        if (threadId.isEmpty() && sendingMessage) {
            ui.toast("Aguarde o primeiro envio terminar.")
            return
        }
        if (voiceStage != 0 || voiceActive() || voice.recording || transcribingThread != null || conversationCapture != null || minutesStreamer != null) {
            ui.toast("Aguarde a gravação atual terminar.")
            return
        }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            conversationPermissionKey = draftKey()
            requestPermissions(arrayOf(android.Manifest.permission.RECORD_AUDIO), ASK_MIC_CONVERSATION)
            return
        }
        stopSpeaking()
        hideKeyboard()
        val session = VoiceConversation(draftKey())
        session.progressAt = System.currentTimeMillis()
        voiceConversation = session
        drawVoiceConversation()
        continueVoiceConversation(session)
    }

    private fun hideKeyboard() {
        if (!::composer.isInitialized) return
        (getSystemService(INPUT_METHOD_SERVICE) as android.view.inputmethod.InputMethodManager).hideSoftInputFromWindow(composer.windowToken, 0)
        composer.clearFocus()
    }

    private fun stopVoiceConversation() {
        val session = voiceConversation ?: return
        voiceConversation = null
        session.ended = true
        conversationCapture?.cancel()
        conversationCapture = null
        session.request?.cancel(true)
        session.job?.let { dismissJob(it) }
        if (session.speaking) stopSpeaking()
        drawVoiceConversation()
    }

    /** Stops the app's voice and drops the queued replies; the full text stays in the chat. */
    private fun interruptVoiceReply(session: VoiceConversation) {
        session.replies.clear()
        if (session.speaking) { stopSpeaking(); session.speaking = false }
        conversationCapture?.strict = false
        haptic()
        updateVoiceConversation()
        continueVoiceConversation(session)
    }

    private fun speakInConversation(session: VoiceConversation, text: String) {
        session.speaking = true
        session.caption = text
        conversationCapture?.strict = true
        updateVoiceConversation()
        speak(text, onDone = {
            if (voiceConversation === session && session.speaking) {
                session.speaking = false
                conversationCapture?.strict = false
                updateVoiceConversation()
                clock.postDelayed({ continueVoiceConversation(session) }, 250)
            }
        })
    }

    private fun continueVoiceConversation(session: VoiceConversation) {
        if (voiceConversation !== session || session.draft != draftKey() || session.ended) return
        if (session.transcribing || session.sending) { updateVoiceConversation(); return }
        if (!session.speaking && session.replies.isNotEmpty() && conversationCapture?.heardSpeech != true) {
            speakInConversation(session, session.replies.removeFirst())
        }
        if (conversationCapture == null && !session.paused) startConversationCapture(session)
        updateVoiceConversation()
    }

    /** The mic stays open while the app talks (echo-cancelled), so speaking over the answer interrupts it. */
    private fun startConversationCapture(session: VoiceConversation) {
        session.sendCapture = false
        var audio: ByteArray? = null
        lateinit var capture: VoiceStreamer
        capture = VoiceStreamer(
            onChunk = { _, wav, _ -> audio = wav },
            onLevel = { level -> runOnUiThread { if (conversationCapture === capture) conversationWave?.level(level) } },
            maxSeconds = 40,
            turnPauseMs = 1300,
            source = android.media.MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            onSpeech = {
                runOnUiThread {
                    if (voiceConversation !== session || conversationCapture !== capture) return@runOnUiThread
                    if (session.speaking) {
                        // Barge-in: the user talked over the answer.
                        stopSpeaking(); session.speaking = false; session.replies.clear()
                        capture.strict = false
                        haptic()
                    }
                    session.caption = ""
                    updateVoiceConversation()
                }
            },
            onReleased = {
                runOnUiThread {
                    if (conversationCapture === capture) conversationCapture = null
                    if (voiceConversation !== session) return@runOnUiThread
                    val utterance = audio
                    if (utterance != null && (capture.heardSpeech || session.sendCapture) && !session.paused) {
                        turnCue()
                        transcribeVoiceTurn(session, utterance)
                    } else if (capture.elapsedMs == 0L && !session.paused) {
                        stopVoiceConversation()
                        ui.toast("O microfone parou de responder.")
                    } else continueVoiceConversation(session)
                }
            },
        )
        capture.strict = session.speaking
        conversationCapture = capture
        runCatching { capture.start() }.onFailure {
            conversationCapture = null
            stopVoiceConversation()
            ui.toast(it.message ?: "Microfone indisponível.")
        }
    }

    /** Short tone + vibration: the turn was heard and is on its way. */
    private fun turnCue() {
        haptic(HapticFeedbackConstants.CONFIRM.takeIf { Build.VERSION.SDK_INT >= 30 } ?: HapticFeedbackConstants.KEYBOARD_TAP)
        runCatching {
            val tone = android.media.ToneGenerator(android.media.AudioManager.STREAM_MUSIC, 35)
            tone.startTone(android.media.ToneGenerator.TONE_PROP_ACK, 120)
            clock.postDelayed({ tone.release() }, 400)
        }
    }

    private val stopWords = setOf("para", "pare", "parar", "espera", "espere", "peraí", "pera", "chega", "silêncio", "cala a boca", "ok", "tá bom", "ta bom", "beleza", "obrigado", "valeu")

    private fun transcribeVoiceTurn(session: VoiceConversation, wav: ByteArray) {
        session.transcribing = true
        updateVoiceConversation()
        session.request = voiceUpload.submit {
            var path = ""
            val result = runCatching {
                val id = api.call("/api/voice/sessions", JSONObject()).str("id")
                check(id.isNotBlank()) { "O servidor não abriu a sessão de voz." }
                path = "/api/voice/sessions/${enc(id)}"
                val data = android.util.Base64.encodeToString(wav, android.util.Base64.NO_WRAP)
                api.call("$path/chunks", obj("seq" to 0, "mime" to "audio/wav", "final" to true, "data" to data))
                api.call("$path/finish", JSONObject())
                val deadline = android.os.SystemClock.elapsedRealtime() + 45_000
                while (android.os.SystemClock.elapsedRealtime() < deadline) {
                    val state = api.call(path)
                    val errors = state.optJSONArray("errors").strings()
                    check(errors.isEmpty() || state.str("text").isNotBlank()) { errors.joinToString("\n") }
                    if (state.optBoolean("finished") && state.optInt("pending") == 0) return@runCatching state.str("text").trim()
                    Thread.sleep(300)
                }
                error("A transcrição demorou demais.")
            }
            // A java.net request may return after cancellation. Close the server session either way.
            if (path.isNotEmpty()) runCatching { api.call(path, method = "DELETE") }
            runOnUiThread {
                if (voiceConversation !== session) return@runOnUiThread
                session.request = null
                session.transcribing = false
                result.onSuccess { text ->
                    val bare = text.lowercase(Locale.ROOT).replace(Regex("[^\\p{L} ]"), "").trim()
                    when {
                        text.isBlank() -> { session.caption = "Não entendi. Pode repetir?"; continueVoiceConversation(session) }
                        bare in stopWords -> { session.caption = ""; continueVoiceConversation(session) }
                        else -> { session.caption = "Você: $text"; sendVoiceTurn(session, text) }
                    }
                }.onFailure {
                    stopVoiceConversation()
                    if (it is SessionExpired) login(it.message.orEmpty())
                    else ui.toast(it.message ?: "Não consegui transcrever a fala.")
                }
            }
        }
    }

    private fun sendVoiceTurn(session: VoiceConversation, text: String) {
        val thread = threadId
        val body = turnBody(text)
        val steer = thread.isNotEmpty() && running() && currentAnswerer() == accountId
        val spoken = SpokenTurn(text, allTurns().map { it.str("id") }.toSet())
        session.sending = true
        updateVoiceConversation()
        request({
            check(!session.ended) { "Conversa por voz encerrada." }
            if (steer) {
                try {
                    api.call("/api/threads/${enc(thread)}/steer", obj("text" to text))
                } catch (error: HarnessHttpError) {
                    if (session.ended || error.status !in setOf(404, 405, 409, 501)) throw error
                    api.call("/api/turn", body)
                }
            } else api.call("/api/turn", body)
        }, onError = { message ->
            if (voiceConversation === session) {
                stopVoiceConversation()
                HDialog(this).setTitle("Não consegui enviar a fala").setMessage("$message\n\n$text")
                    .setPositiveButton("Copiar fala") { _, _ ->
                        val clipboard = getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager
                        clipboard.setPrimaryClip(android.content.ClipData.newPlainText("Fala", text))
                    }.setNegativeButton("Fechar", null).show()
            }
        }, scoped = false) { result ->
            val created = result.str("threadId")
            // Opening a first turn follows the same draft-to-thread transition as typed messages.
            if (thread.isEmpty() && created.isNotEmpty() && threadId.isEmpty() && session.draft == draftKey()) {
                threadId = created
                newCwd = ""
                val previousDraft = session.draft
                session.draft = draftKey()
                prefs.getString(previousDraft, null)?.let { draft ->
                    prefs.edit().putString(session.draft, draft).remove(previousDraft).apply()
                }
                saveThread()
            }
            if (voiceConversation !== session) {
                if (tab == TAB_CHAT && threadId.isNotEmpty() && threadId in listOf(thread, created)) readHistory()
                return@request
            }
            session.sending = false
            session.sentAt = System.currentTimeMillis()
            session.progressAt = session.sentAt
            session.progressKey = ""
            if (thread.isNotEmpty() && created.isNotEmpty() && created != thread && threadId == thread) {
                session.draft = draftKey(created)
                openThread(created, "Nova conversa", threadCwd, result.str("accountId"))
            }
            spoken.id = result.str("turnId").ifBlank { result.optJSONObject("turn")?.str("id").orEmpty() }
            session.waiting += spoken
            if (session.waiting.size > 64) session.waiting.removeAt(0)
            if (steer) session.caption = "Orientação enviada à execução atual."
            if (result.optBoolean("queued")) session.caption = "Na fila: entra quando a execução atual terminar."
            readHistory(silent = true)
            readQueue()
            checkVoiceReplies()
            continueVoiceConversation(session)
        }
    }

    /**
     * What gets spoken: the opening of the answer (usually its summary), without links, paths or code.
     * The full answer stays in the chat.
     */
    private fun spokenSummary(markdown: String): String {
        val plain = markdown.replace(Regex("```[\\s\\S]*?```"), "\n\n")
            .replace(Regex("\\[([^\\]]+)]\\([^)]*\\)"), "$1")
            .replace(Regex("https?://\\S+"), "")
            .replace(Regex("`([^`]*)`")) { m -> val v = m.groupValues[1]; if ('/' in v || v.length > 40) "" else v }
            .replace(Regex("(?m)^\\s*\\|.*\\|\\s*$"), "")
            .replace(Regex("(?:~|\\.{0,2})/[\\w./-]+"), "")
            .replace(Regex("(?m)^#+\\s*"), "").replace("**", "").replace("__", "")
        val paragraphs = plain.split(Regex("\\n\\s*\\n")).map { it.trim() }.filter { it.isNotEmpty() }
        val sentences = mutableListOf<String>()
        var length = 0
        for (p in paragraphs) {
            val line = p.lines().joinToString(" ") { it.replace(Regex("^\\s*([-*•]|\\d+[.)])\\s+"), "").trim() }
            for (s in Regex("(?<=[.!?…])\\s+").split(line).map { it.trim() }.filter { it.isNotEmpty() }) {
                if (sentences.size >= 3 || (sentences.isNotEmpty() && length + s.length > 320)) break
                sentences += s; length += s.length
            }
            if (sentences.size >= 3 || length > 200) break
        }
        val summary = sentences.joinToString(" ").replace(Regex("\\s+"), " ").replace(Regex("\\s+([,.;:!?])"), "$1").trim()
        if (summary.isBlank()) return "Respondi no chat."
        val rest = plain.replace(Regex("\\s+"), " ").length - summary.length
        return if (rest > 160) "$summary Os detalhes estão no chat." else summary
    }

    /** While the agent works, say briefly what it is doing, so the silence does not feel like a hang. */
    private fun maybeSpeakProgress(session: VoiceConversation) {
        if (!running() || session.speaking || session.transcribing || session.sending || session.paused) return
        if (session.waiting.isEmpty() || conversationCapture?.heardSpeech == true || session.replies.isNotEmpty()) return
        val now = System.currentTimeMillis()
        val turn = allTurns().lastOrNull() ?: return
        val step = turn.optJSONArray("items").objects().lastOrNull { it.str("type") !in setOf("userMessage", "agentMessage") }
        val key = step?.let { it.str("type") + ":" + it.str("id") }.orEmpty()
        val sinceLast = now - session.progressAt
        if (sinceLast < 18_000 || (key == session.progressKey && sinceLast < 60_000)) return
        val phrase = when (step?.str("type")) {
            "commandExecution" -> "Estou rodando um comando."
            "fileChange" -> step.optJSONArray("changes").objects().firstOrNull()?.str("path")?.substringAfterLast('/')
                ?.substringBeforeLast('.')?.let { "Estou editando $it." } ?: "Estou editando arquivos."
            "webSearch" -> "Estou pesquisando."
            "mcpToolCall" -> "Estou usando uma ferramenta."
            "plan" -> "Estou planejando os passos."
            "reasoning" -> reasoningText(step).lines().firstOrNull { it.isNotBlank() }?.replace("**", "")?.trim()
                ?.takeIf { it.length in 4..90 }?.let { "Ainda pensando: $it." } ?: "Ainda analisando."
            else -> "Ainda trabalhando."
        }
        session.progressAt = now
        session.progressKey = key
        speakInConversation(session, phrase)
    }

    private fun checkVoiceReplies(completion: JSONObject? = null) {
        val session = voiceConversation ?: return
        val turns = listOfNotNull(completion) + allTurns()
        val handled = session.handledTurns
        val iterator = session.waiting.iterator()
        while (iterator.hasNext()) {
            val spoken = iterator.next()
            val turn = turns.firstOrNull {
                val id = it.str("id")
                if (spoken.id.isNotEmpty()) id == spoken.id
                else id !in spoken.existingTurns && id !in handled && it.optJSONArray("items").objects().any { item ->
                    item.str("type") == "userMessage" && item.optJSONArray("content").objects().any { part ->
                        part.str("text").trim() == spoken.text
                    }
                }
            } ?: continue
            val id = turn.str("id")
            val status = turn.str("status")
            if (status !in setOf("completed", "failed", "interrupted", "cancelled")) continue
            val answer = turn.optJSONArray("items").objects()
                .lastOrNull { it.str("type") == "agentMessage" && it.str("text").isNotBlank() }?.str("text")
            if (status == "completed" && answer.isNullOrBlank() && id !in handled) continue
            iterator.remove()
            if (!handled.add(id)) continue
            if (handled.size > 128) handled.remove(handled.first())
            when {
                status == "completed" && answer != null -> session.replies.addLast(spokenSummary(answer))
                status == "failed" -> session.replies.addLast("A execução falhou. Veja os detalhes no chat.")
            }
        }
        continueVoiceConversation(session)
    }

    private fun startServerVoice(hold: Boolean) {
        if (voiceConversation != null || conversationCapture != null) {
            ui.toast("Encerre a conversa por voz para usar o ditado.")
            return
        }
        if (!::listenBar.isInitialized || tab != TAB_CHAT) return
        clock.postDelayed({ pollEngines() }, 800)
        if (voiceStage != 0 || transcribingThread != null || voice.recording) { ui.toast("Aguarde a gravação atual terminar."); return }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.RECORD_AUDIO), ASK_MIC_LIVE); return
        }
        stopSpeaking()
        voiceHoldMode = hold; voiceBaseText = composer.text.toString().trim(); voiceLastComposite = composer.text.toString()
        voiceEdited = false; voiceAutoSendPending = false; serverVoiceHasText = false; voiceHint = ""
        val session = VoiceUploadSession()
        voiceThreadKey = draftKey()
        val s = VoiceStreamer(
            onChunk = { seq, wav, final ->
                voiceUpload.execute {
                    if (session.closed || session.error.isNotEmpty()) return@execute
                    runCatching {
                        val id = session.id.ifEmpty { error("Sem sessão de voz.") }
                        api.call("/api/voice/sessions/${enc(id)}/chunks", obj("seq" to seq, "mime" to "audio/wav", "final" to final,
                            "data" to android.util.Base64.encodeToString(wav, android.util.Base64.NO_WRAP)))
                        if (final && !session.closed) api.call("/api/voice/sessions/${enc(id)}/finish", JSONObject())
                    }.onFailure { session.error = it.message ?: "Falha ao enviar o áudio." }
                }
            },
            onLevel = { level -> runOnUiThread { if (::listenDot.isInitialized) { listenDot.scaleX = 1f + level * 1.5f; listenDot.scaleY = 1f + level * 1.5f } } },
            onPcm = { feedPreview(it) },
        )
        voiceUpload.execute {
            if (session.closed) return@execute
            runCatching { session.id = api.call("/api/voice/sessions", JSONObject()).str("id") }
                .onFailure { session.error = it.message ?: "A transcrição no servidor está indisponível." }
        }
        voiceUploadSession = session
        runCatching { s.start() }.onFailure {
            closeVoiceSession()
            ui.toast("Não consegui usar o microfone: ${it.message}")
            return
        }
        streamer = s
        voiceStage = 1; voiceStageSince = System.currentTimeMillis()
        startPreview()
        listenBar.visibility = View.VISIBLE; showComposerControls(false)
        listenLabel.text = if (hold) "Gravando · solte para ${if (prefs.getBoolean("holdSends", true)) "enviar" else "parar"}" else "Gravando · fale à vontade, toque em Concluir"
        window.decorView.keepScreenOn = true
        clock.removeCallbacks(voicePoll); clock.postDelayed(voicePoll, 900)
    }

    private fun finishServerVoice() {
        if (voiceStage != 1) return
        voiceStage = 2; voiceStageSince = System.currentTimeMillis()
        streamer?.stop()
        stopPreview()
        if (!serverVoiceHasText && streamer?.heardSpeech == false && (streamer?.elapsedMs ?: 0) < 1500) { cancelServerVoice(); ui.toast("Gravação curta demais."); return }
        listenLabel.text = "Transcrevendo o final…"
        setFinishing(true)
    }

    private fun cancelServerVoice() {
        streamer?.cancel(); streamer = null
        closeVoiceSession()
        if (voiceStage in 1..2 && ::composer.isInitialized && draftKey() == voiceThreadKey) { composer.setText(voiceBaseText); composer.setSelection(composer.text.length) }
        endServerVoice()
    }

    private fun endServerVoice() {
        clock.removeCallbacks(voicePoll)
        setFinishing(false); setShimmer(false)
        stopPreview()
        streamer = null; voiceStage = 0; serverVoiceHasText = false; voiceAutoSendPending = false; voiceHint = ""
        if (::listenBar.isInitialized) { listenBar.visibility = View.GONE; showComposerControls(true) }
        window.decorView.keepScreenOn = false
        updateLive()
    }

    private val voicePoll = object : Runnable {
        override fun run() {
            val session = voiceUploadSession ?: return
            val uploadError = session.error
            if (uploadError.isNotEmpty()) {
                if (voiceStage == 2 && serverVoiceHasText) {
                    closeVoiceSession()
                    endServerVoice()
                    ui.toast("Transcrição interrompida. O texto disponível foi mantido.")
                } else {
                    cancelServerVoice()
                    HDialog(this@MainActivity).setTitle("Não consegui transcrever").setMessage("$uploadError\n\nVocê pode usar o ditado do Google no menu de voz.").setPositiveButton("OK", null).show()
                }
                return
            }
            val s = streamer
            if (voiceStage == 1 && s != null) {
                val sec = s.elapsedMs / 1000
                listenLabel.text = "${if (voiceHoldMode) "Solte para terminar" else "Gravando"} · ${sec / 60}:${"%02d".format(sec % 60)}"
                if (s.elapsedMs >= VoiceStreamer.MAX_SECONDS * 1000L - 500) finishServerVoice()
            }
            val id = session.id
            if (id.isNotEmpty() && !voicePollBusy) {
                voicePollBusy = true
                worker.execute {
                    val data = runCatching { api.call("/api/voice/sessions/${enc(id)}") }.getOrNull()
                    runOnUiThread { voicePollBusy = false; if (data != null && voiceUploadSession === session) onVoiceSession(data) }
                }
            }
            // Give up waiting on the accurate pass after a while: the live text stays.
            if (voiceStage == 3 && System.currentTimeMillis() - voiceStageSince > 150_000) { finalizeServerVoice(null); return } // refine + cleanup can take ~1 min on a cold start
            clock.postDelayed(this, if (voiceStage == 1) 900L else 600L)
        }
    }

    /** Puts the transcript in the composer unless the user edited it meanwhile. */
    private fun putVoiceText(text: String) {
        val composite = listOf(voiceBaseText, text).filter { it.isNotBlank() }.joinToString(" ")
        if (tab != TAB_CHAT || !::composer.isInitialized || draftKey() != voiceThreadKey) {
            prefs.edit().putString(voiceThreadKey, composite).apply(); return
        }
        if (voiceEdited) return
        if (composer.text.toString() != voiceLastComposite) { voiceEdited = true; return }
        voiceLastComposite = composite
        composer.setText(composite); composer.setSelection(composer.text.length)
        if (voiceStage in 1..2) {
            serverVoiceHasText = text.isNotBlank()
            if (voiceStage == 2) setFinishing(true)
        }
    }

    private fun onVoiceSession(data: JSONObject) {
        val text = data.str("text")
        val pending = data.optInt("pending"); val refining = data.optInt("refining")
        when (voiceStage) {
            // The instant preview wins while it works; if it stopped, the server text takes over.
            1 -> if (text.isNotBlank() && (previewText().isBlank() || !previewHealthy)) putVoiceText(text)
            2 -> if (!data.optBoolean("finished") || pending != 0) {
                if (text.isNotBlank() && (previewText().isBlank() || !previewHealthy)) putVoiceText(text)
            } else {
                // The instant preview (phone recognizer) is usually better than the quick server pass:
                // keep it on screen until the accurate pass arrives, instead of swapping in the quick text.
                // Trust the preview only if it was still alive at the end and is not much shorter than
                // the server's quick text (the phone recognizer sometimes stops mid-speech).
                val previewWords = previewText().split(Regex("\\s+")).count { it.isNotBlank() }
                val quickWords = text.split(Regex("\\s+")).count { it.isNotBlank() }
                val keepPreview = previewText().isNotBlank() && previewHealthy && previewWords >= quickWords * 0.8 && refining > 0 && prefs.getBoolean("voiceRefine", true)
                val parsed = parseVoice(if (keepPreview) previewText() else text)
                if (parsed.command != null) { putVoiceText(""); endServerVoice(); runVoiceCommand(parsed.command, parsed.text); closeVoiceSession(); return }
                putVoiceText(parsed.text)
                if (parsed.text.isBlank() && refining == 0) { endServerVoice(); closeVoiceSession(); ui.toast("Não identifiquei fala. Tente de novo."); return }
                voiceAutoSendPending = parsed.send || (voiceHoldMode && prefs.getBoolean("holdSends", true)) || (!voiceHoldMode && prefs.getBoolean("voiceAutoSend", false))
                if (refining == 0 || !prefs.getBoolean("voiceRefine", true)) { finalizeServerVoice(null); return }
                if (voiceAutoSendPending && !prefs.getBoolean("waitRefine", true)) { finalizeServerVoice(null); return }
                // Live text is ready: hand the composer back while the accurate pass finishes.
                voiceStage = 3; voiceStageSince = System.currentTimeMillis()
                setFinishing(false); setShimmer(true)
                listenBar.visibility = View.GONE; showComposerControls(true); window.decorView.keepScreenOn = false
                voiceHint = if (voiceAutoSendPending) "✨ Refinando antes de enviar… toque aqui ou em Enviar para mandar como está" else "✨ Refinando com o modelo preciso… toque aqui para manter o texto atual"
                updateLive()
            }
            3 -> if (refining == 0) finalizeServerVoice(text) else {
                val phase = if (data.str("phase") == "polish") "Pontuando" else "Refinando com o modelo preciso"
                voiceHint = if (voiceAutoSendPending) "✨ $phase antes de enviar… toque aqui ou em Enviar para mandar como está" else "✨ $phase… toque aqui para manter o texto atual"
                updateLive()
            }
        }
    }

    private fun finalizeServerVoice(refined: String?) {
        if (refined != null) {
            val parsed = parseVoice(refined)
            if (parsed.text.isNotBlank()) putVoiceText(parsed.text)
        }
        val send = voiceAutoSendPending && !voiceEdited
        val key = voiceThreadKey
        closeVoiceSession()
        endServerVoice()
        if (send && ::composer.isInitialized && draftKey() == key && composer.text.isNotBlank()) { sentByVoice = threadId.ifEmpty { "new" }; haptic(); submit() }
        else if (refined != null && !voiceEdited) ui.toast("Texto refinado.")
    }

    /** Stops the accurate pass and keeps whatever is in the composer. */
    private fun stopRefine(message: String?) {
        if (voiceStage != 3) return
        val send = voiceAutoSendPending && message != null
        closeVoiceSession(); endServerVoice()
        message?.let { ui.toast(it) }
        if (send && ::composer.isInitialized && composer.text.isNotBlank()) { sentByVoice = threadId.ifEmpty { "new" }; submit() }
    }

    private fun closeVoiceSession() {
        val session = voiceUploadSession ?: return
        voiceUploadSession = null
        session.closed = true
        voiceUpload.execute {
            if (session.id.isNotEmpty()) worker.execute { runCatching { api.call("/api/voice/sessions/${enc(session.id)}", method = "DELETE") } }
        }
    }

    // ── Voice commands shared by both engines ──
    private class VoiceParse(val text: String, val send: Boolean, val command: String?)

    private fun parseVoice(raw: String): VoiceParse {
        val br = Locale("pt", "BR")
        var text = raw.trim()
        val plain = text.lowercase(br).trimEnd('.', '!', ',', '?', ' ')
        if (plain in setOf("cancelar", "cancela", "apagar", "apaga", "descartar")) return VoiceParse("", false, "cancel")
        if (plain in setOf("parar execução", "parar a execução", "interromper", "parar resposta", "parar a resposta")) return VoiceParse("", false, "stop")
        if (plain.startsWith("nova conversa sem projeto")) return VoiceParse(text.split(Regex("\\s+")).drop(4).joinToString(" ").trimStart(',', ':', '.', ' '), true, "new-noproject")
        if (plain.startsWith("nova conversa")) return VoiceParse(text.split(Regex("\\s+")).drop(2).joinToString(" ").trimStart(',', ':', '.', ' '), true, "new")
        val sendWords = listOf("pode enviar", "enviar", "envia", "manda", "mandar")
        val word = sendWords.firstOrNull { plain == it || plain.endsWith(" $it") }
        if (word != null) {
            val cut = text.lowercase(br).lastIndexOf(word)
            if (cut >= 0) text = text.substring(0, cut).trim().trimEnd(',', '.', ' ')
        }
        return VoiceParse(text, word != null, null)
    }

    private fun runVoiceCommand(command: String, text: String) {
        when (command) {
            "cancel" -> { haptic(); ui.toast("Ditado descartado.") }
            "stop" -> if (running()) interrupt() else ui.toast("Nada em execução.")
            "new", "new-noproject" -> {
                startNewChat(if (command == "new-noproject") "" else threadCwd.ifEmpty { newCwd })
                if (text.isNotBlank() && ::composer.isInitialized) { composer.setText(text); sentByVoice = "new"; submit() }
            }
        }
    }

    // ───────────────────────── Live voice ─────────────────────────
    // Tap the mic: live dictation inside the app (words appear as you speak).
    // Hold the mic: push-to-talk; releasing finishes and, by default, sends.
    // Spoken commands: end with "enviar"; "cancelar"; "parar execução"; "nova conversa …"; "nova conversa sem projeto …".

    private lateinit var listenBar: LinearLayout
    private lateinit var listenDot: View
    private lateinit var listenLabel: TextView
    private var recognizer: android.speech.SpeechRecognizer? = null
    private var dictationBase = ""
    private var dictationHeard = ""
    private var dictationHold = false
    private var dictationFinishing = false
    private var liveDictationDraft = ""
    private var sentByVoice = ""

    @android.annotation.SuppressLint("ClickableViewAccessibility")
    // ── Voice model load status (top of the composer) and typed-text review ──
    private lateinit var engineStrip: LinearLayout
    private var reviewButton: ImageButton? = null
    private var reviewBusy = false
    private var enginePollAt = 0L
    private val enginePoll = Runnable { pollEngines() }

    private fun pollEngines(warm: Boolean = false) {
        clock.removeCallbacks(enginePoll)
        if (!::engineStrip.isInitialized || isFinishing) return
        worker.execute {
            val data = runCatching { if (warm) api.call("/api/voice/warm", JSONObject()) else api.call("/api/voice/engines") }.getOrNull()
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                var loading = false
                if (data != null) { loading = listOf("fast", "best").any { data.optJSONObject(it)?.optString("state") == "loading" }; drawEngines(data) }
                if (NotifyService.appVisible) clock.postDelayed(enginePoll, if (loading) 1000L else 15000L)
            }
        }
    }

    private fun drawEngines(data: JSONObject) {
        engineStrip.removeAllViews()
        for ((key, label) in listOf("fast" to "Ao vivo", "best" to "Refino forte")) {
            val e = data.optJSONObject(key) ?: JSONObject()
            val state = e.optString("state", "off")
            val pct = if (state == "loading") (e.optDouble("elapsedMs", 0.0) / e.optDouble("expectedMs", 1.0).coerceAtLeast(1.0) * 100).toInt().coerceIn(0, 95) else 0
            val (color, note) = when (state) {
                "loading" -> C.LAV to "$pct%"
                "ready" -> C.GREEN to if (e.optBoolean("busy")) "trabalhando" else "pronto"
                else -> C.TX3 to "em espera"
            }
            val chip = ui.column().apply {
                background = ui.shape(Color.TRANSPARENT, 10, 1, C.LINE); setPadding(dp(8), dp(3), dp(8), dp(2))
                contentDescription = "$label: $note"
                setOnClickListener { haptic(); pollEngines(warm = true) }
            }
            val line = ui.row()
            line.addView(ui.dot(color, 6), ui.lp(dp(6), dp(6), end = 5))
            line.addView(ui.text("$label · $note", 10.5f, if (state == "off") C.TX3 else C.TX2).apply { maxLines = 1 }, ui.lp(WRAP, WRAP))
            chip.addView(line, ui.lp(WRAP, WRAP))
            if (state == "loading") chip.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
                max = 100; progress = pct; progressTintList = android.content.res.ColorStateList.valueOf(C.LAV); progressBackgroundTintList = android.content.res.ColorStateList.valueOf(C.LINE)
            }, ui.lp(MATCH, dp(3), top = 2))
            engineStrip.addView(chip, ui.lp(WRAP, WRAP, end = 6))
        }
    }

    private fun reviewText() {
        val source = composer.text.toString()
        if (source.trim().length < 3) { ui.toast("Digite um texto para revisar."); return }
        if (reviewBusy) return
        reviewBusy = true; haptic()
        reviewButton?.animate()?.alpha(0.5f)?.setDuration(150)?.start()
        composer.animate().alpha(0.6f).setDuration(200).start()
        worker.execute {
            val result = runCatching { api.call("/api/local-tools/refine-text", obj("text" to source)) }
            runOnUiThread {
                reviewBusy = false; composer.animate().alpha(1f).setDuration(200).start(); reviewButton?.alpha = 1f
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.onFailure { ui.toast("Revisão: ${it.message ?: "falhou"}") }.onSuccess { data ->
                    when {
                        composer.text.toString() != source -> ui.toast("Você editou o texto durante a revisão; mantive a sua versão.")
                        !data.optBoolean("changed") -> ui.toast("Nenhuma correção necessária.")
                        else -> {
                            composer.setText(data.optString("text")); composer.setSelection(composer.text.length)
                            ui.snack("Texto revisado.", "Desfazer") { composer.setText(source); composer.setSelection(composer.text.length) }
                        }
                    }
                }
            }
        }
    }

    private fun micButton(): View {
        val button = ui.iconButton(R.drawable.ic_mic, "Voz: toque para ditar, segure para falar e enviar", C.TX2, bordered = false) {}
        var downAt = 0L
        var holdStarted = false
        val holdStart = Runnable { holdStarted = true; haptic(HapticFeedbackConstants.LONG_PRESS); startVoice(hold = true) }
        button.setOnTouchListener { v, e ->
            when (e.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downAt = System.currentTimeMillis(); holdStarted = false
                    v.animate().scaleX(1.25f).scaleY(1.25f).setDuration(120).start()
                    if (!voiceActive()) clock.postDelayed(holdStart, 350)
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    clock.removeCallbacks(holdStart); v.animate().scaleX(1f).scaleY(1f).setDuration(120).start()
                    if (holdStarted) { if (e.actionMasked == MotionEvent.ACTION_CANCEL) cancelVoice() else finishVoice() }
                    else if (e.actionMasked == MotionEvent.ACTION_UP && System.currentTimeMillis() - downAt < 600) {
                        haptic(); if (voiceActive()) finishVoice() else startVoice(hold = false)
                    }
                }
            }
            true
        }
        return button
    }

    private fun startLiveDictation(hold: Boolean) {
        if (voiceConversation != null || conversationCapture != null) {
            ui.toast("Encerre a conversa por voz para usar o ditado.")
            return
        }
        if (!::listenBar.isInitialized || tab != TAB_CHAT) return
        if (transcribingThread != null || voice.recording) { ui.toast("Aguarde a gravação atual terminar."); return }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.RECORD_AUDIO), ASK_MIC_LIVE); return
        }
        if (!android.speech.SpeechRecognizer.isRecognitionAvailable(this)) { ui.toast("Reconhecimento de voz indisponível neste aparelho. Usando a gravação no servidor."); startRecording(); return }
        stopSpeaking()
        recognizer?.destroy()
        dictationHold = hold; dictationFinishing = false; dictationHeard = ""
        dictationBase = composer.text.toString().trim()
        liveDictationDraft = draftKey()
        val r = android.speech.SpeechRecognizer.createSpeechRecognizer(this)
        recognizer = r
        r.setRecognitionListener(object : android.speech.RecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {
                listenLabel.text = if (dictationHold) "Ouvindo · solte para ${if (prefs.getBoolean("holdSends", true)) "enviar" else "parar"}" else "Ouvindo · fale à vontade"
            }
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) { val level = ((rmsdB + 2f) / 12f).coerceIn(0f, 1f); listenDot.scaleX = 1f + level; listenDot.scaleY = 1f + level }
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() { listenLabel.text = "Processando…" }
            override fun onPartialResults(partial: Bundle?) {
                if (recognizer !== r) return
                val text = partial?.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty()
                if (text.isNotBlank()) {
                    dictationHeard = text
                    showDictation(text)
                    if (dictationFinishing) setFinishing(true)
                }
            }
            override fun onResults(results: Bundle?) {
                if (recognizer !== r) return
                val text = results?.getStringArrayList(android.speech.SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull().orEmpty().ifBlank { dictationHeard }
                endDictation(text)
            }
            override fun onError(error: Int) {
                if (recognizer !== r) return
                val heard = dictationHeard
                if (heard.isNotBlank()) { endDictation(heard); return }
                closeListenBar()
                if (error != android.speech.SpeechRecognizer.ERROR_CLIENT) ui.toast(when (error) {
                    android.speech.SpeechRecognizer.ERROR_NO_MATCH, android.speech.SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "Não ouvi nada. Tente de novo."
                    android.speech.SpeechRecognizer.ERROR_NETWORK, android.speech.SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Sem conexão para o reconhecimento de voz."
                    android.speech.SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Sem permissão de microfone."
                    else -> "O reconhecimento de voz falhou (código $error)."
                })
            }
            override fun onEvent(eventType: Int, params: Bundle?) {}
        })
        val intent = Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE, "pt-BR")
            putExtra(android.speech.RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            putExtra(android.speech.RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, if (hold) 10_000L else 2500L)
            putExtra(android.speech.RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, if (hold) 10_000L else 2500L)
            if (prefs.getBoolean("voiceOffline", false)) putExtra(android.speech.RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
        }
        listenBar.visibility = View.VISIBLE; showComposerControls(false)
        listenLabel.text = "Preparando o microfone…"
        window.decorView.keepScreenOn = true
        runCatching { r.startListening(intent) }.onFailure { closeListenBar(); ui.toast("Não consegui iniciar o ditado: ${it.message}") }
    }

    private fun showDictation(text: String) {
        val joined = listOf(dictationBase, text).filter { it.isNotBlank() }.joinToString(" ")
        composer.setText(joined); composer.setSelection(composer.text.length)
        listenLabel.text = "“${text.takeLast(60)}”"
    }

    private fun finishLiveDictation() {
        val r = recognizer ?: return
        dictationFinishing = true
        listenLabel.text = "Finalizando…"
        setFinishing(true)
        runCatching { r.stopListening() }
        // Some recognizers never deliver onResults after a manual stop: use what was heard.
        clock.postDelayed({ if (recognizer === r && dictationFinishing) endDictation(dictationHeard) }, 2500)
    }

    private fun cancelLiveDictation() {
        recognizer?.let { runCatching { it.cancel() } }
        if (::composer.isInitialized) { composer.setText(dictationBase); composer.setSelection(composer.text.length) }
        closeListenBar(); ui.toast("Ditado cancelado.")
    }

    private fun closeListenBar() {
        val active = recognizer
        recognizer = null; dictationFinishing = false
        active?.destroy()
        setFinishing(false)
        if (!::listenBar.isInitialized) return
        listenBar.visibility = View.GONE; showComposerControls(true)
        window.decorView.keepScreenOn = false
    }

    /** Applies the spoken text plus any voice command. */
    private fun endDictation(raw: String) {
        val hold = dictationHold
        val base = dictationBase
        closeListenBar()
        if (!::composer.isInitialized || tab != TAB_CHAT) return
        fun put(value: String) { composer.setText(listOf(base, value).filter { it.isNotBlank() }.joinToString(" ")); composer.setSelection(composer.text.length) }
        if (raw.isBlank()) { put(""); return }
        val parsed = parseVoice(raw)
        if (parsed.command != null) { put(""); runVoiceCommand(parsed.command, parsed.text); return }
        put(parsed.text)
        if (parsed.send || (hold && prefs.getBoolean("holdSends", true)) || (!hold && prefs.getBoolean("voiceAutoSend", false))) {
            if (composer.text.isNotBlank()) { sentByVoice = threadId.ifEmpty { "new" }; submit() }
        } else composer.requestFocus()
    }

    // ── Reading answers aloud ──
    private var tts: android.speech.tts.TextToSpeech? = null
    private var ttsReady = false
    private var androidSpeechGeneration = 0

    private fun speak(markdown: String, forceAndroid: Boolean = false, onDone: (() -> Unit)? = null) {
        val text = markdown.replace(Regex("```[\\s\\S]*?```"), " Há um bloco de código. ").replace(Regex("https?://\\S+"), " link ")
            .replace(Regex("`([^`]*)`"), "$1").replace(Regex("\\[([^\\]]+)]\\([^)]*\\)"), "$1")
            .replace(Regex("^[#>*\\-\\s]+", RegexOption.MULTILINE), "").replace("**", "").replace("*", "").trim()
        if (text.isBlank()) { onDone?.invoke(); return }
        if (onDone == null && voiceConversation != null) {
            ui.toast("Encerre a conversa por voz para ouvir uma mensagem separadamente.")
            return
        }
        if (!forceAndroid && useNaturalVoice()) {
            androidSpeechGeneration++
            tts?.stop()
            speakNatural(text, onFail = { speak(markdown, forceAndroid = true, onDone = onDone) }, onDone = onDone)
            return
        }
        val generation = ++androidSpeechGeneration
        val go = {
            val engine = tts
            if (engine == null) onDone?.invoke()
            else {
                engine.stop()
                val parts = text.chunked(3500)
                val last = "answer-$generation-${parts.lastIndex}"
                engine.setOnUtteranceProgressListener(object : android.speech.tts.UtteranceProgressListener() {
                    override fun onStart(id: String?) = Unit
                    override fun onDone(id: String?) { if (id == last) finish() }
                    @Deprecated("Required by Android for older engines")
                    override fun onError(id: String?) {
                        if (id == last) runOnUiThread {
                            if (generation == androidSpeechGeneration) {
                                ui.toast("O Android não conseguiu reproduzir a resposta.")
                                onDone?.invoke()
                            }
                        }
                    }
                    private fun finish() = runOnUiThread { if (generation == androidSpeechGeneration) onDone?.invoke() }
                })
                parts.forEachIndexed { i, part ->
                    val outcome = engine.speak(part, if (i == 0) android.speech.tts.TextToSpeech.QUEUE_FLUSH else android.speech.tts.TextToSpeech.QUEUE_ADD, null, "answer-$generation-$i")
                    if (i == parts.lastIndex && outcome != android.speech.tts.TextToSpeech.SUCCESS) onDone?.invoke()
                }
            }
        }
        if (tts != null && ttsReady) { go(); return }
        tts?.shutdown()
        tts = android.speech.tts.TextToSpeech(this) { status ->
            clock.post {
                if (generation != androidSpeechGeneration || isDestroyed) return@post
                ttsReady = status == android.speech.tts.TextToSpeech.SUCCESS
                if (ttsReady) {
                    val portuguese = Locale.forLanguageTag("pt-BR")
                    tts?.let { if (it.isLanguageAvailable(portuguese) >= 0) it.language = portuguese }
                    tts?.setSpeechRate(1.1f)
                    go()
                }
                else { ui.toast("Leitura em voz alta indisponível."); onDone?.invoke() }
            }
        }
    }
    private fun stopSpeaking() { androidSpeechGeneration++; tts?.stop(); stopNatural() }
    private fun speaking() = tts?.isSpeaking == true || naturalPlaying

    // ── Natural voice (Piper on the server), chunked so playback starts in about a second ──
    private var naturalPlayer: android.media.MediaPlayer? = null
    private var naturalQueue: MutableList<String> = mutableListOf()
    private var naturalSession = 0
    private var naturalPlaying = false
    private val naturalFiles = HashMap<Int, java.io.File>()

    private fun useNaturalVoice() = prefs.getString("ttsEngine", "natural") == "natural"

    /** Splits text into sentence groups of up to ~350 characters. */
    private fun speechChunks(text: String): List<String> {
        val sentences = Regex("(?<=[.!?…:;])\\s+|\\n+").split(text).map { it.trim() }.filter { it.isNotEmpty() }
        val out = mutableListOf<String>(); val current = StringBuilder()
        for (s in sentences) {
            // Short first part so playback starts fast; bigger parts afterwards.
            val limit = if (out.isEmpty()) 140 else 350
            if (current.isNotEmpty() && current.length + s.length > limit) { out += current.toString(); current.setLength(0) }
            if (s.length > 350) { s.chunked(350).forEach { out += it } } else { if (current.isNotEmpty()) current.append(' '); current.append(s) }
        }
        if (current.isNotEmpty()) out += current.toString()
        return out
    }

    private fun speakNatural(text: String, onFail: () -> Unit, onDone: (() -> Unit)? = null) {
        stopNatural()
        val session = ++naturalSession
        naturalQueue = speechChunks(text).take(60).toMutableList()
        naturalPlaying = true
        val files = naturalFiles
        val total = naturalQueue.size
        val fetching = mutableMapOf<Int, MutableList<(java.io.File?) -> Unit>>()
        var lastError = ""
        fun fetch(index: Int, then: (java.io.File?) -> Unit) {
            if (index >= total) { then(null); return }
            files[index]?.let { then(it); return }
            fetching[index]?.let { it.add(then); return }
            fetching[index] = mutableListOf(then)
            val chunk = naturalQueue[index]
            worker.execute {
                val file = runCatching {
                    val bytes = api.bytes("/api/tts?text=${enc(chunk)}")
                    java.io.File(cacheDir, "tts-$session-$index.ogg").apply { writeBytes(bytes) }
                }.onFailure { lastError = it.message ?: "falha de conexão" }.getOrNull()
                runOnUiThread {
                    val callbacks = fetching.remove(index).orEmpty()
                    if (session == naturalSession) {
                        if (file != null) files[index] = file
                        callbacks.forEach { it(file) }
                    } else file?.delete()
                }
            }
        }
        fun play(index: Int) {
            if (session != naturalSession) return
            if (index >= total) { naturalPlaying = false; onDone?.invoke(); return }
            fetch(index) { file ->
                if (session != naturalSession) return@fetch
                if (file == null) { naturalPlaying = false; if (index == 0) { ui.toast("Voz natural indisponível ($lastError). Usando a voz do Android."); onFail() } else { ui.toast("A voz natural parou no meio. Tente de novo."); onDone?.invoke() }; return@fetch }
                fetch(index + 1) {} // prefetch the next part while this one plays
                val player = android.media.MediaPlayer()
                naturalPlayer = player
                runCatching {
                    player.setAudioAttributes(android.media.AudioAttributes.Builder().setUsage(android.media.AudioAttributes.USAGE_MEDIA).setContentType(android.media.AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    player.setDataSource(file.absolutePath)
                    player.setOnCompletionListener { it.release(); file.delete(); if (naturalPlayer === it) naturalPlayer = null; play(index + 1) }
                    player.setOnErrorListener { p, what, extra ->
                        p.release(); file.delete()
                        if (naturalPlayer === p) naturalPlayer = null
                        if (session == naturalSession) {
                            naturalPlaying = false
                            if (index == 0) onFail()
                            else { ui.toast("O celular não tocou o áudio (erro $what/$extra)."); onDone?.invoke() }
                        }
                        true
                    }
                    player.setOnPreparedListener {
                        if (session != naturalSession) return@setOnPreparedListener
                        runCatching { it.start() }.onFailure {
                            player.release(); file.delete(); naturalPlayer = null; naturalPlaying = false
                            if (index == 0) onFail() else onDone?.invoke()
                        }
                    }
                    player.prepareAsync()
                }.onFailure { player.release(); file.delete(); naturalPlayer = null; naturalPlaying = false
                    if (index == 0) { ui.toast("O celular não abriu o áudio da voz natural (${it.message}). Usando a voz do Android."); onFail() }
                    else onDone?.invoke() }
            }
        }
        play(0)
    }

    private fun stopNatural() {
        naturalSession++
        naturalPlaying = false
        naturalPlayer?.let { runCatching { it.stop() }; it.release() }
        naturalPlayer = null
        naturalFiles.values.forEach { it.delete() }
        naturalFiles.clear()
    }

    // ── Meaning-based search results (rendered under a list of conversations) ──
    private fun semanticResults(container: LinearLayout, query: String, onOpen: () -> Unit = {}) {
        container.removeAllViews()
        if (query.trim().length < 3) return
        container.addView(ui.caption("Pelo significado"), ui.lp(top = 6, bottom = 6))
        val loading = ui.text("Buscando…", 12f, C.TX3); container.addView(loading)
        request({ api.call("/api/local-tools/search?q=${enc(query.trim())}&limit=6").optJSONArray("results").objects() }, onError = { loading.text = it }, scoped = false) { results ->
            container.removeView(loading)
            if (results.isEmpty()) { container.addView(ui.text("Nada parecido nas conversas indexadas.", 12f, C.TX3)); return@request }
            results.forEach { r ->
                val row = ui.column().apply { setPadding(dp(10), dp(8), dp(10), dp(8)); background = ui.shape(0xff151926.toInt(), 12, 1, 0xff2a3150.toInt()) }
                row.addView(ui.text(r.str("title").ifBlank { "Conversa" }, 13.5f, C.TX, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
                row.addView(ui.text(r.str("snippet"), 11.5f, C.TX2).apply { maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 2))
                row.setOnClickListener { onOpen(); val id = r.str("threadId"); if (id != threadId) openThread(id, r.str("title").ifBlank { "Conversa" }) else show(TAB_CHAT) }
                container.addView(row, ui.lp(bottom = 6))
            }
        }
    }



    // ── Conversation navigation ──
    private fun startNewChat(cwd: String) {
        threadId = ""; threadTitle = "Nova conversa"; threadCwd = cwd; newCwd = cwd; newDraftId = java.util.UUID.randomUUID().toString(); contextSnapshot = null; accessMode = ""
        older = emptyList(); latest = emptyList(); queue = emptyList(); next = ""; rendered = ""
        turnViews.clear(); daySeparators.clear(); clearLiveBubble(); pendingBubble = null
        saveThread(); show(TAB_CHAT)
        if (::composer.isInitialized) composer.requestFocus()
        ui.toast(if (cwd.isEmpty()) "Nova conversa sem projeto." else "Nova conversa em ${projectFor(cwd).ifEmpty { cwd.substringAfterLast('/') }}.")
    }

    /** Bottom sheet to jump between recent conversations without leaving the chat. */
    private fun conversationSwitcher() {
        ui.sheet("Conversas") { body, dialog ->
            val here = threadCwd.ifEmpty { newCwd }
            val quick = ui.row()
            quick.addView(ui.action(if (here.isEmpty()) "+ Nova" else "+ Nova aqui", primary = true) { dialog.dismiss(); startNewChat(here) }, ui.lp(0, dp(44), 1f, end = 6))
            quick.addView(ui.action("+ Sem projeto") { dialog.dismiss(); startNewChat("") }, ui.lp(0, dp(44), 1f, end = 6))
            quick.addView(ui.action("Outra…") { dialog.dismiss(); newConversationSheet() }, ui.lp(0, dp(44), 1f))
            body.addView(quick, ui.lp(bottom = 10))
            val search = ui.field("Buscar conversas…")
            body.addView(search, ui.lp(bottom = 8))
            val list = ui.column()
            body.addView(list)
            var all: List<JSONObject> = projectsCache?.second.orEmpty().sortedByDescending { it.optDouble("updatedAt", 0.0) }
            fun draw() {
                list.removeAllViews()
                val q = search.text.toString().trim().lowercase()
                val rows = all.filter { q.isEmpty() || (it.str("name") + " " + it.str("preview")).lowercase().contains(q) }.take(30)
                if (rows.isEmpty()) list.addView(ui.text(if (all.isEmpty()) "Carregando…" else "Nada encontrado.", 13f, C.TX3), ui.lp(top = 6))
                rows.forEach { t ->
                    val id = t.str("id"); val title = t.str("name").ifBlank { t.str("preview") }.ifBlank { "Conversa sem título" }
                    val row = ui.row().apply { setPadding(dp(10), dp(10), dp(10), dp(10)); if (id == threadId) background = ui.shape(0xff161a26.toInt(), 12, 1, 0xff33406a.toInt()) }
                    val active = t.optJSONObject("status")?.str("type") == "active"
                    row.addView(ui.dot(if (active) C.LAV else if (id == threadId) C.GREEN else 0xff3a3f4a.toInt(), 7).also { if (active) pulse(it) }, ui.lp(dp(7), dp(7), end = 10))
                    val texts = ui.column()
                    texts.addView(ui.text(title, 14f).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
                    val updated = t.optDouble("updatedAt", 0.0)
                    texts.addView(ui.text(listOf(projectFor(t.str("cwd")).ifEmpty { "Sem projeto" }, if (updated > 0) ago((updated * 1000).toLong()) else "").filter { it.isNotBlank() }.joinToString(" · "), 11f, C.TX3).apply { maxLines = 1 })
                    t.optJSONObject("localSummary")?.str("summary")?.takeIf { it.isNotBlank() }?.let { summary ->
                        texts.addView(ui.text(summary, 11.5f, C.TX2).apply { maxLines = 2; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 2))
                    }
                    row.addView(texts, ui.lp(0, WRAP, 1f))
                    row.setOnClickListener { dialog.dismiss(); if (id != threadId) openThread(id, title, t.str("cwd"), t.str("accountId")) }
                    list.addView(row)
                }
            }
            val semanticBox = ui.column()
            body.addView(semanticBox)
            val semantic = Runnable { if (dialog.isShowing) semanticResults(semanticBox, search.text.toString()) { dialog.dismiss() } }
            search.addTextChangedListener(object : android.text.TextWatcher {
                override fun afterTextChanged(e: android.text.Editable?) { draw(); clock.removeCallbacks(semantic); if (search.text.trim().length >= 3) clock.postDelayed(semantic, 700) else semanticBox.removeAllViews() }
                override fun beforeTextChanged(a: CharSequence?, b: Int, c: Int, d: Int) {}
                override fun onTextChanged(a: CharSequence?, b: Int, c: Int, d: Int) {}
            })
            draw()
            request({ api.call("/api/threads?archived=false&search=").optJSONArray("threads").objects() }, onError = {}, scoped = false) { threads ->
                all = threads.sortedByDescending { it.optDouble("updatedAt", 0.0) }
                if (dialog.isShowing) draw()
            }
        }
    }

    private fun voiceMenu() {
        if (transcribingThread != null) { ui.toast("Aguarde a transcrição terminar."); return }
        ui.sheet("Mensagem por voz") { body, dialog ->
            val saved = java.io.File(prefs.getString("pendingVoicePath", "").orEmpty())
            if (saved.isFile && saved.parentFile == cacheDir) menuOption(body, "Retomar áudio pendente", "Tentar novamente a transcrição da gravação preservada") {
                dialog.dismiss(); transcribeRecording(saved, prefs.getBoolean("pendingVoiceSend", false), prefs.getString("pendingVoiceThread", "").orEmpty(), prefs.getString("pendingVoiceDraft", "").orEmpty())
            }
            body.addView(ui.text("Toque no microfone para gravar · segure para falar e soltar.\nComandos: termine com “enviar”; diga “cancelar”, “parar execução”, “nova conversa …” ou “nova conversa sem projeto …”.", 12f, C.TX2), ui.lp(bottom = 10))
            val google = useGoogleVoice()
            menuOption(body, "Motor de voz: ${if (google) "Google (instantâneo)" else "Servidor Whisper (preciso)"}", if (google) "Rápido, mas erra mais e para nas pausas · toque para usar o servidor" else "Sem limite de pausas; texto rápido enquanto fala e versão precisa logo depois · toque para usar o Google") {
                prefs.edit().putString("voiceEngine", if (google) "server" else "google").apply(); dialog.dismiss(); voiceMenu()
            }
            menuOption(body, "Gravar agora", "Toque em Concluir quando terminar de falar") { dialog.dismiss(); startVoice(hold = false) }
            menuOption(body, "Gravar ata de reunião", "Grava a reunião (até 2 h) e o assistente local escreve a ata") { dialog.dismiss(); minutesRecorder() }
            fun toggle(key: String, def: Boolean, title: String, on: String, off: String) = menuOption(body, "$title: ${if (prefs.getBoolean(key, def)) "ligado" else "desligado"}", if (prefs.getBoolean(key, def)) on else off) {
                prefs.edit().putBoolean(key, !prefs.getBoolean(key, def)).apply(); dialog.dismiss(); voiceMenu()
            }
            toggle("holdSends", true, "Soltar envia", "Ao segurar e soltar o microfone, a mensagem vai direto", "Ao soltar, o texto fica no campo para revisar")
            toggle("voiceAutoSend", false, "Ditado envia sozinho", "No ditado por toque, envia ao terminar de falar", "No ditado por toque, o texto fica para revisar")
            if (!useGoogleVoice()) {
                toggle("voicePreview", true, "Texto instantâneo enquanto fala", "Mostra as palavras na hora (reconhecimento do celular); o Whisper corrige ao terminar", "Mostra só o texto do Whisper, por trechos")
                toggle("voiceRefine", true, "Refinar com o modelo preciso", "Depois do texto rápido, troca pela transcrição do large-v3-turbo", "Usa só o texto rápido")
                toggle("waitRefine", true, "Esperar o refinamento para enviar", "Envio automático aguarda o texto preciso (alguns segundos)", "Envio automático usa o texto rápido")
            }
            menuOption(body, "Voz das respostas: ${if (useNaturalVoice()) "Natural (servidor)" else "Android"}", if (useNaturalVoice()) "Voz Piper gerada na sua VPS · toque para usar a do Android" else "Voz de leitura do sistema · toque para usar a natural") {
                prefs.edit().putString("ttsEngine", if (useNaturalVoice()) "android" else "natural").apply(); dialog.dismiss(); voiceMenu()
            }
            toggle("voiceReadAnswers", false, "Ler respostas em voz alta", "Lê a resposta quando a mensagem foi enviada por voz", "Use “Ouvir” em cada resposta")
            toggle("voiceOffline", false, "Preferir reconhecimento offline", "Usa o modelo do aparelho quando disponível (mais privado)", "Usa o serviço padrão do Android")
            menuOption(body, "Ditado do celular (janela do Android)", "Usa a tela de voz do sistema") { dialog.dismiss(); startPhoneDictation() }
            menuOption(body, "Gravar e transcrever no servidor", "Grave até 3 minutos; o texto será processado na VPS") { dialog.dismiss(); startRecording() }
        }
    }

    private fun startPhoneDictation() {
        val intent = Intent(android.speech.RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE_MODEL, android.speech.RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(android.speech.RecognizerIntent.EXTRA_LANGUAGE, "pt-BR")
            putExtra(android.speech.RecognizerIntent.EXTRA_PROMPT, "Fale sua mensagem")
        }
        dictationThread = threadId; dictationDraft = draftKey()
        runCatching { @Suppress("DEPRECATION") startActivityForResult(intent, DICTATE_PHONE) }
            .onFailure { ui.toast("Ditado indisponível. Use a gravação no servidor ou o microfone do teclado.") }
    }

    private fun startRecording() {
        if (voiceConversation != null || conversationCapture != null) {
            ui.toast("Encerre a conversa por voz para usar o ditado.")
            return
        }
        val pending = java.io.File(prefs.getString("pendingVoicePath", "").orEmpty())
        if (pending.isFile && pending.parentFile == cacheDir) { ui.toast("Retome ou descarte o áudio pendente antes de gravar outro."); return }
        if (transcribingThread != null) { ui.toast("Aguarde a transcrição terminar."); return }
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.RECORD_AUDIO), ASK_MIC); return
        }
        runCatching { voice.start() }.onFailure { ui.toast("Não consegui usar o microfone: ${it.message}"); return }
        showRecording(true)
        clock.post(meter)
    }

    private fun showComposerControls(show: Boolean) {
        val visibility = if (show) View.VISIBLE else View.GONE
        composerRow.visibility = visibility
        sendButton?.visibility = visibility
    }

    private fun showRecording(on: Boolean) {
        if (!::recordingBar.isInitialized) return
        recordingBar.visibility = if (on) View.VISIBLE else View.GONE
        showComposerControls(!on)
        composer.visibility = if (on) View.GONE else View.VISIBLE
        composerHint.visibility = if (on) View.VISIBLE else if (running()) View.VISIBLE else View.GONE
        composerHint.text = if (on) "Gravando · toque em Parar e transcrever ao terminar" else "Em execução · Enviar coloca na fila; Orientar altera a execução atual"
        window.decorView.keepScreenOn = on
    }

    private fun finishRecording(send: Boolean) {
        clock.removeCallbacks(meter)
        val file = voice.stop()
        showRecording(false)
        if (file == null) { ui.toast("Gravação curta demais. Tente novamente."); return }
        transcribeRecording(file, send, threadId, draftKey())
    }

    private fun transcribeRecording(file: java.io.File, send: Boolean, voiceThread: String, voiceDraft: String) {
        transcribingThread = voiceThread
        prefs.edit().putString("pendingVoicePath", file.absolutePath).putString("pendingVoiceThread", voiceThread).putString("pendingVoiceDraft", voiceDraft).putBoolean("pendingVoiceSend", send).apply()
        // Runs in the background (tray); the text lands in the right conversation's draft when ready.
        val tjob = startJob("Transcrever áudio")
        worker.execute {
            val result = runCatching {
                val data = android.util.Base64.encodeToString(file.readBytes(), android.util.Base64.NO_WRAP)
                val job = api.call("/api/voice/transcriptions", obj("mime" to "audio/mp4", "data" to data))
                val id = job.str("id"); var answer = job
                val deadline = System.currentTimeMillis() + 310_000
                while (answer.str("status") == "processing" && System.currentTimeMillis() < deadline) {
                    Thread.sleep(900); answer = api.call("/api/voice/transcriptions/${enc(id)}")
                }
                if (answer.str("status") == "processing") error("A transcrição ainda não terminou. Tente novamente mais tarde.")
                if (answer.str("status") != "completed") error(answer.str("error").ifBlank { "Não consegui transcrever o áudio." })
                answer.str("text").trim().ifEmpty { error("Não identifiquei fala no áudio.") }
            }
            runOnUiThread {
                transcribingThread = null
                dismissJob(tjob)
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.onSuccess { text ->
                    file.delete(); prefs.edit().remove("pendingVoicePath").remove("pendingVoiceThread").remove("pendingVoiceDraft").remove("pendingVoiceSend").apply()
                    if (tab == TAB_CHAT && threadId == voiceThread && draftKey() == voiceDraft) {
                        val current = composer.text.toString().trim()
                        composer.setText(listOf(current, text).filter { it.isNotEmpty() }.joinToString(" ")); composer.setSelection(composer.text.length)
                        updateLive(); if (send) submit()
                    } else {
                        val old = prefs.getString(voiceDraft, "").orEmpty().trim()
                        prefs.edit().putString(voiceDraft, listOf(old, text).filter { it.isNotEmpty() }.joinToString(" ")).apply()
                        if (voiceThread.isEmpty()) {
                            HDialog(this).setTitle("Transcrição concluída").setMessage(text)
                                .setPositiveButton("Copiar texto") { _, _ -> (getSystemService(CLIPBOARD_SERVICE) as android.content.ClipboardManager).setPrimaryClip(android.content.ClipData.newPlainText("Transcrição", text)); ui.toast("Texto copiado.") }
                                .setNegativeButton("Fechar", null).show()
                        } else ui.toast("Transcrição salva no rascunho da conversa.")
                    }
                }.onFailure { error ->
                    if (error is SessionExpired) { login(error.message.orEmpty()); ui.toast("O áudio ficou guardado no cache do app.") }
                    else HDialog(this).setTitle("Não consegui transcrever").setMessage("${error.message ?: "Falha de conexão."}\n\nA gravação está preservada neste aparelho.")
                        .setPositiveButton("Tentar novamente") { _, _ -> transcribeRecording(file, send, voiceThread, voiceDraft) }
                        .setNegativeButton("Descartar áudio") { _, _ -> file.delete(); prefs.edit().remove("pendingVoicePath").remove("pendingVoiceThread").remove("pendingVoiceDraft").remove("pendingVoiceSend").apply() }.setCancelable(false).show()
                }
            }
        }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == ASK_NOTIFY) {
            if (grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED) setNotifications(true)
            else { prefs.edit().putBoolean("notifications", false).apply(); ui.toast("Sem permissão de notificações. Libere em Configurações › Apps › Codex Harness.") }
            return
        }
        if (requestCode == ASK_MIC_CONVERSATION) {
            val key = conversationPermissionKey
            conversationPermissionKey = null
            if (key != null && tab == TAB_CHAT && key == draftKey()) {
                if (grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED) startVoiceConversation()
                else ui.toast("Sem acesso ao microfone.")
            }
            return
        }
        if (requestCode == ASK_MIC_LIVE) {
            if (grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED) startVoice(hold = false)
            else ui.toast("Sem acesso ao microfone. Libere em Configurações › Apps › Codex Harness.")
            return
        }
        if (requestCode == ASK_MIC) {
            if (grantResults.firstOrNull() == android.content.pm.PackageManager.PERMISSION_GRANTED) startRecording()
            else ui.toast("Sem acesso ao microfone. Libere em Configurações › Apps › Codex Harness.")
        }
    }

    // ───────────────────────── Attachments ─────────────────────────

    private fun attachMenu() {
        ui.sheet("Adicionar à mensagem") { body, dialog ->
            body.addView(ui.text("Escolha até 12 fotos ou arquivos (até 10 imagens), com 40 MB no total.", 12.5f, C.TX2), ui.lp(bottom = 12))
            menuOption(body, "✦ Gerar imagem (IA local)", "Rascunho de ícone ou ilustração; depois toque em Anexar à mensagem") { dialog.dismiss(); generateImageSheet() }
            fun choose(images: Boolean) {
                dialog.dismiss()
                val intent = if (images) Intent(Intent.ACTION_GET_CONTENT).setType("image/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                else Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE).putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                runCatching { @Suppress("DEPRECATION") startActivityForResult(intent, if (images) PICK_IMAGES else PICK_FILES) }.onFailure { ui.toast("Nenhum app para escolher arquivos.") }
            }
            menuOption(body, "Fotos e imagens", "Escolher imagens da galeria ou de arquivos") { choose(true) }
            menuOption(body, "Arquivos", "Escolher documentos e outros arquivos") { choose(false) }
        }
    }

    @Deprecated("Activity result callback")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION") super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == DICTATE_PHONE) {
            if (resultCode != RESULT_OK || data == null) return
            val text = data.getStringArrayListExtra(android.speech.RecognizerIntent.EXTRA_RESULTS)?.firstOrNull()?.trim().orEmpty()
            if (text.isEmpty()) { ui.toast("Não identifiquei fala. Tente novamente."); return }
            if (tab == TAB_CHAT && threadId == dictationThread && draftKey() == dictationDraft) {
                val current = composer.text.toString().trim(); composer.setText(listOf(current, text).filter { it.isNotEmpty() }.joinToString(" ")); composer.setSelection(composer.text.length)
                if (prefs.getBoolean("voiceAutoSend", false)) submit()
            } else {
                val old = prefs.getString(dictationDraft, "").orEmpty().trim(); prefs.edit().putString(dictationDraft, listOf(old, text).filter { it.isNotEmpty() }.joinToString(" ")).apply(); ui.toast("Ditado salvo no rascunho da conversa.")
            }
            return
        }
        if (resultCode != RESULT_OK || data == null || requestCode !in setOf(PICK_IMAGES, PICK_FILES)) return
        val uris = data.clipData?.let { clip -> (0 until clip.itemCount).map { clip.getItemAt(it).uri } } ?: listOfNotNull(data.data)
        addAttachmentUris(uris)
    }

    /** Shared by the picker and by paste (long-press ▸ Colar, keyboard clipboard, keyboard images). */
    private fun addAttachmentUris(uris: List<Uri>) {
        worker.execute {
            val added = mutableListOf<Attachment>(); var problem = ""
            for (uri in uris) {
                if (attachments.size + added.size >= 12) { problem = "Máximo de 12 anexos por mensagem."; break }
                runCatching { readAttachment(uri) }.onSuccess { added += it }.onFailure { problem = it.message ?: "Não consegui ler um arquivo." }
            }
            runOnUiThread {
                val total = (attachments + added).sumOf { it.size }
                if (total > 40L * 1024 * 1024) ui.toast("O limite é 40 MB por mensagem.")
                else { attachments += added; drawAttachments() }
                if (problem.isNotEmpty()) ui.toast(problem)
            }
        }
    }

    private fun readAttachment(uri: Uri): Attachment {
        var name = "arquivo"; var size = -1L
        contentResolver.query(uri, null, null, null, null)?.use { c ->
            if (c.moveToFirst()) {
                c.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME).takeIf { it >= 0 }?.let { name = c.getString(it) ?: name }
                c.getColumnIndex(android.provider.OpenableColumns.SIZE).takeIf { it >= 0 }?.let { size = c.getLong(it) }
            }
        }
        if (size > 20L * 1024 * 1024) error("$name passa de 20 MB.")
        var mime = contentResolver.getType(uri) ?: "application/octet-stream"
        var bytes = contentResolver.openInputStream(uri)?.use { it.readBytes() } ?: error("Não consegui abrir $name.")
        val image = mime.startsWith("image/")
        if (image && (bytes.size > 3 * 1024 * 1024 || mime !in setOf("image/png", "image/jpeg", "image/webp", "image/gif"))) {
            // Large photos: resize to 2048 px JPEG, as the web composer does.
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            var sample = 1
            while (bounds.outWidth / sample > 4096 || bounds.outHeight / sample > 4096) sample *= 2
            val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample }) ?: error("Imagem inválida: $name")
            val scale = minOf(1f, 2048f / maxOf(decoded.width, decoded.height))
            val scaled = if (scale < 1f) Bitmap.createScaledBitmap(decoded, (decoded.width * scale).toInt(), (decoded.height * scale).toInt(), true) else decoded
            bytes = java.io.ByteArrayOutputStream().use { out -> scaled.compress(Bitmap.CompressFormat.JPEG, 86, out); out.toByteArray() }
            mime = "image/jpeg"; name = name.substringBeforeLast('.') + ".jpg"
        }
        return Attachment(name, mime, android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP), image, bytes.size.toLong())
    }

    private fun drawAttachments() {
        refreshSendState()
        if (!::attachmentStrip.isInitialized) return
        attachmentStrip.removeAllViews()
        for (file in attachments.toList()) {
            val tile = FrameLayout(this)
            val bytes = { android.util.Base64.decode(file.data, android.util.Base64.NO_WRAP) }
            if (file.image) {
                val thumb = ImageView(this).apply { scaleType = ImageView.ScaleType.CENTER_CROP; background = ui.shape(C.CARD2, 12); clipToOutline = true; outlineProvider = android.view.ViewOutlineProvider.BACKGROUND }
                tile.addView(thumb, FrameLayout.LayoutParams(dp(72), dp(72)))
                worker.execute { val bmp = runCatching { decodeSampled(bytes(), 240) }.getOrNull(); runOnUiThread { bmp?.let { thumb.setImageBitmap(it) } } }
            } else {
                tile.addView(ui.column().apply {
                    gravity = Gravity.CENTER; background = ui.shape(C.CARD2, 12, 1, C.LINE2); setPadding(dp(6), dp(6), dp(6), dp(6))
                    addView(ui.text(file.name.substringAfterLast('.', "arq").take(5).uppercase(), 13f, C.LAV, bold = true).apply { gravity = Gravity.CENTER })
                    addView(ui.text(file.name, 9.5f, C.TX2).apply { maxLines = 2; gravity = Gravity.CENTER; ellipsize = android.text.TextUtils.TruncateAt.MIDDLE }, ui.lp(top = 2))
                }, FrameLayout.LayoutParams(dp(72), dp(72)))
            }
            tile.contentDescription = "Prévia de ${file.name}"
            tile.setOnClickListener { previewFile(file.name, file.mime, bytes) }
            tile.addView(ui.text("✕", 11f, Color.WHITE, bold = true).apply {
                gravity = Gravity.CENTER; contentDescription = "Remover ${file.name}"
                background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(0xdd101218.toInt()); setStroke(dp(1), C.LINE2) }
                setOnClickListener { attachments.remove(file); drawAttachments() }
            }, FrameLayout.LayoutParams(dp(24), dp(24), Gravity.TOP or Gravity.END).apply { setMargins(0, dp(3), dp(3), 0) })
            attachmentStrip.addView(tile, ui.lp(WRAP, WRAP, end = 8, top = 6))
        }
    }

    // ───────────────────────── In-app update ─────────────────────────

    private fun installUpdate(release: JSONObject) {
        if (!updater.canInstall()) {
            HDialog(this).setTitle("Permitir atualizações do app")
                .setMessage("Para instalar a nova versão sem passar pelo navegador, o Android precisa que você permita que o Codex Harness instale apps. Ative a opção e volte aqui.")
                .setPositiveButton("Abrir configurações") { _, _ -> updater.openInstallPermission() }
                .setNegativeButton("Depois", null).show()
            return
        }
        val ujob = startJob("Baixar versão ${release.str("versionName")}")
        worker.execute {
            val result = runCatching { updater.downloadAndInstall(release) { p -> jobUpdate(ujob, p, "Baixando") } }
            runOnUiThread {
                dismissJob(ujob)
                result.onSuccess { ui.toast("Confirme a instalação na janela do Android.") }
                result.onFailure { ui.toast(it.message ?: "A atualização falhou.") }
            }
        }
    }

    private fun newConversationSheet(initialCwd: String = "") {
        val start = {
            ui.sheet("Nova conversa") { body, dialog ->
                var cwd = initialCwd
                body.addView(ui.text("A conversa começa sem mensagens anteriores. As instruções globais do servidor continuam valendo.", 12f, C.TX2), ui.lp(bottom = 10))
                body.addView(ui.caption("Projeto"), ui.lp(top = 6, bottom = 8))
                val projectBox = ui.column()
                fun drawProjects() {
                    projectBox.removeAllViews()
                    val chips = mutableListOf<View>(ui.choice("Sem projeto", cwd.isEmpty()) { cwd = ""; drawProjects() })
                    projects.forEach { p -> chips += ui.choice(p.str("name").ifBlank { p.str("cwd").substringAfterLast('/') }, cwd == p.str("cwd")) { cwd = p.str("cwd"); drawProjects() } }
                    projectBox.addView(ui.flow(chips))
                }
                drawProjects()
                body.addView(projectBox)
                body.addView(ui.action("+ Criar projeto") { dialog.dismiss(); createProjectSheet() }, ui.lp(MATCH, dp(44), top = 8))
                body.addView(ui.caption("Conta"), ui.lp(top = 16, bottom = 8))
                val accountBox = ui.column()
                val modelPreview = ui.text("", 13f, C.TX2)
                fun refreshModelPreview() {
                    val id = accountId
                    modelPreview.text = "Consultando modelo…"
                    request({ api.call("/api/accounts/${enc(id)}/models") }, onError = {
                        if (dialog.isShowing && accountId == id) modelPreview.text = "Modelo inicial não confirmado pelo servidor."
                    }) { catalog ->
                        modelCatalogs[id] = catalog.optJSONArray("models").objects()
                        if (dialog.isShowing && accountId == id) {
                            val name = modelName(id, model)
                            modelPreview.text = if (name.isBlank()) "Modelo inicial a confirmar no primeiro envio." else "Modelo inicial · $name"
                        }
                    }
                }
                fun drawAccounts() {
                    accountBox.removeAllViews()
                    accountBox.addView(ui.flow(accounts.filter { it.optBoolean("enabled") && it.optBoolean("available") }.map { acc ->
                        ui.choice(acc.str("label"), acc.str("id") == accountId) {
                            if (accountId != acc.str("id")) {
                                accountId = acc.str("id"); model = ""; effort = ""; saveSelection()
                                drawAccounts()
                                refreshModelPreview()
                            }
                        }
                    }))
                }
                drawAccounts()
                body.addView(accountBox)
                body.addView(modelPreview, ui.lp(top = 8))
                refreshModelPreview()
                body.addView(ui.action("Começar conversa", primary = true) {
                    dialog.dismiss()
                    threadId = ""; threadTitle = "Nova conversa"; threadCwd = cwd; newCwd = cwd; newDraftId = java.util.UUID.randomUUID().toString(); contextSnapshot = null; accessMode = ""
                    older = emptyList(); latest = emptyList(); queue = emptyList(); next = ""; rendered = ""
                    saveThread(); show(TAB_CHAT)
                    composer.requestFocus()
                }, ui.lp(MATCH, dp(48), top = 20))
            }
        }
        if (projects.isEmpty() || accounts.isEmpty()) request({ api.call("/api/projects").optJSONArray("projects").objects() to api.call("/api/accounts") }) { (p, a) ->
            projects = p; accounts = a.optJSONArray("accounts").objects(); rotation = a.optJSONObject("rotation") ?: JSONObject(); start()
        } else start()
    }

    private fun createProjectSheet() {
        request({ api.call("/api/bootstrap").str("projectsRoot") }) { root ->
            if (!root.startsWith("/")) { ui.toast("Não consegui descobrir a pasta de projetos."); return@request }
            ui.sheet("Criar projeto") { body, dialog ->
                body.addView(ui.text("Uma pasta nova será criada no servidor em $root.", 12.5f, C.TX2), ui.lp(bottom = 10))
                body.addView(ui.caption("Nome do projeto"), ui.lp(bottom = 6))
                val name = ui.field("Ex.: Meu projeto"); body.addView(name)
                body.addView(ui.caption("Nome da pasta"), ui.lp(top = 12, bottom = 6))
                val folder = ui.field("Ex.: meu-projeto"); body.addView(folder)
                body.addView(ui.text("Use letras minúsculas, números e hífens.", 11.5f, C.TX3), ui.lp(top = 5))
                lateinit var save: TextView
                save = ui.action("Criar e iniciar conversa", primary = true) {
                    if (!save.isEnabled) return@action
                    val label = name.text.toString().trim(); val slug = folder.text.toString().trim()
                    if (label.isBlank() || (slug.length > 63 || !slug.matches(Regex("[a-z0-9]+(?:-[a-z0-9]+)*")))) { ui.toast("Informe o nome e uma pasta válida."); return@action }
                    save.isEnabled = false
                    request({ api.call("/api/projects", obj("name" to label, "cwd" to "$root/$slug", "createDirectory" to true)) }, onError = { save.isEnabled = true; ui.toast(it) }) { data ->
                        save.isEnabled = true
                        projects = data.optJSONArray("projects").objects()
                        val created = data.optJSONObject("project")?.str("cwd").orEmpty()
                        dialog.dismiss(); if (created.isNotEmpty()) newConversationSheet(created) else ui.toast("Projeto criado. Escolha-o na lista.")
                    }
                }
                body.addView(save, ui.lp(MATCH, dp(48), top = 18))
            }
        }
    }

    private fun projectFor(cwd: String): String {
        if (cwd.isBlank()) return ""
        return projects.firstOrNull { it.str("cwd") == cwd }?.str("name")?.ifBlank { null } ?: cwd.substringAfterLast('/')
    }

    // ───────────────────────── Links, images and previews ─────────────────────────

    private fun localUrl(path: String) = "/api/local-files?path=${enc(path)}&preview=1"

    private fun openLink(url: String) {
        when {
            url.startsWith("http://") || url.startsWith("https://") -> runCatching { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }.onFailure { ui.toast("Não consegui abrir o link.") }
            url.removePrefix("file://").startsWith("/home/") -> {
                val path = url.removePrefix("file://")
                when {
                    Regex("\\.(png|jpe?g|webp|gif)$", RegexOption.IGNORE_CASE).containsMatchIn(path) -> showImage(path, path.substringAfterLast('/'))
                    Regex("\\.html?$", RegexOption.IGNORE_CASE).containsMatchIn(path) -> showPreview(path, path.substringAfterLast('/'))
                    else -> showWeb("$BASE/api/local-files?path=${enc(path)}", path.substringAfterLast('/'))
                }
            }
            else -> ui.toast("Link não suportado no app: $url")
        }
    }

    private fun loadImage(path: String, view: ImageView) = loadApiImage(localUrl(path), view)

    /** Any authenticated image path (/api/local-files, /api/images, /api/files), cached by path. */
    private fun loadApiImage(apiPath: String, view: ImageView) {
        images.get(apiPath)?.let { view.setImageBitmap(it); return }
        view.setImageDrawable(ui.shape(0xff1a1d24.toInt(), 10))
        worker.execute {
            val bitmap = runCatching { decodeSampled(api.bytes(apiPath), 1600) }.getOrNull()
            runOnUiThread {
                if (bitmap != null) { images.put(apiPath, bitmap); view.setImageBitmap(bitmap) }
                else view.contentDescription = "Imagem indisponível"
            }
        }
    }

    private fun decodeSampled(bytes: ByteArray, maxPx: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        var sample = 1
        while (bounds.outWidth / sample > maxPx || bounds.outHeight / sample > maxPx) sample *= 2
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })
    }


    private fun fullscreen(build: (FrameLayout, Dialog) -> Unit) {
        val dialog = Dialog(this, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
        val frame = FrameLayout(this).apply { setBackgroundColor(0xf2050608.toInt()) }
        Overlay.track(frame)
        build(frame, dialog)
        frame.addView(ui.text("✕", 20f, Color.WHITE).apply {
            setPadding(dp(16), dp(12), dp(16), dp(12)); contentDescription = "Fechar"; setOnClickListener { dialog.dismiss() }
        }, FrameLayout.LayoutParams(WRAP, WRAP, Gravity.TOP or Gravity.END))
        dialog.setContentView(frame)
        dialog.show()
    }

    // ───────────────────────── Background jobs (design system: never block the app) ─────────────────────────
    // Long operations run in the background: a small tray shows their progress on top of whatever
    // screen is open, and an in-app snackbar offers "Abrir" when each one finishes.

    private class BgJob(val id: Int, val title: String) {
        @Volatile var progress = -1 // -1 indeterminate, 0..100
        @Volatile var note = ""
        @Volatile var state = "running" // running | done | failed
        var open: (() -> Unit)? = null
        val startedAt = System.currentTimeMillis()
    }
    private val bgJobs = mutableListOf<BgJob>()
    private var bgSeq = 0
    private var tray: LinearLayout? = null

    private fun startJob(title: String, announce: Boolean = true): BgJob {
        val job = BgJob(++bgSeq, title)
        synchronized(bgJobs) { bgJobs.add(job) }
        if (announce) {
            haptic()
            ui.toast("$title em segundo plano — pode continuar usando o app.")
        }
        refreshTray()
        return job
    }

    private fun jobUpdate(job: BgJob, progress: Int = job.progress, note: String = job.note) {
        job.progress = progress; job.note = note
        runOnUiThread { refreshTray() }
    }

    private fun jobFinish(job: BgJob, ok: Boolean, message: String, open: (() -> Unit)? = null) {
        job.state = if (ok) "done" else "failed"; job.note = message; job.open = open
        runOnUiThread {
            if (isFinishing || isDestroyed) return@runOnUiThread
            haptic(if (ok) HapticFeedbackConstants.CONFIRM.takeIf { Build.VERSION.SDK_INT >= 30 } ?: HapticFeedbackConstants.LONG_PRESS else HapticFeedbackConstants.LONG_PRESS)
            if (ok && open != null) ui.snack("✓ ${job.title}: $message", "Abrir") { open(); dismissJob(job) }
            else ui.toast(if (ok) "✓ ${job.title}: $message" else "✕ ${job.title}: $message")
            refreshTray()
        }
    }

    private fun dismissJob(job: BgJob) { synchronized(bgJobs) { bgJobs.remove(job) }; refreshTray() }

    /** Floating pill with the running jobs; tap opens the list. Re-attached to the topmost layer. */
    private fun refreshTray() {
        val running = synchronized(bgJobs) { bgJobs.filter { it.state == "running" } }
        val finished = synchronized(bgJobs) { bgJobs.filter { it.state != "running" } }
        val host = Overlay.top(this)
        val pill = tray ?: ui.row().apply {
            background = ui.shape(0xff1c2030.toInt(), 22, 1, 0xff3d4383.toInt()); setPadding(dp(14), dp(9), dp(16), dp(9)); elevation = dp(8).toFloat()
            setOnClickListener { jobsSheet() }
        }.also { tray = it }
        if (running.isEmpty() && finished.isEmpty()) { (pill.parent as? ViewGroup)?.removeView(pill); return }
        pill.removeAllViews()
        if (running.isNotEmpty()) {
            pill.addView(ProgressBar(this).apply { isIndeterminate = true }, ui.lp(dp(16), dp(16), end = 8))
            val first = running.first()
            pill.addView(ui.text(if (running.size == 1) "${first.title}${if (first.progress in 1..99) " · ${first.progress}%" else ""}" else "${running.size} tarefas em andamento", 12.5f, C.TX, bold = true))
        } else {
            pill.addView(ui.text("✓ ${finished.size} pronta${if (finished.size > 1) "s" else ""} · ver", 12.5f, C.GREEN, bold = true))
        }
        if (pill.parent !== host) {
            (pill.parent as? ViewGroup)?.removeView(pill)
            host.addView(pill, FrameLayout.LayoutParams(WRAP, WRAP, Gravity.BOTTOM or Gravity.END).apply { setMargins(0, 0, dp(14), dp(150)) })
        }
    }

    private fun jobsSheet() {
        ui.sheet("Tarefas em segundo plano") { body, dialog ->
            val list = synchronized(bgJobs) { bgJobs.toList() }.reversed()
            if (list.isEmpty()) body.addView(ui.text("Nenhuma tarefa.", 13f, C.TX3))
            list.forEach { job ->
                val card = ui.card(C.CARD, C.LINE, 14, 12)
                val head = ui.row()
                head.addView(ui.text(job.title, 14f, bold = true), ui.lp(0, WRAP, 1f))
                head.addView(ui.text(when (job.state) { "running" -> if (job.progress in 0..100) "${job.progress}%" else "em andamento"; "done" -> "pronta"; else -> "falhou" }, 12f, when (job.state) { "done" -> C.GREEN; "failed" -> C.RED; else -> C.LAV }))
                card.addView(head)
                if (job.note.isNotBlank()) card.addView(ui.text(job.note, 12f, C.TX2), ui.lp(top = 4))
                if (job.state == "running") card.addView(ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { max = 100; isIndeterminate = job.progress !in 0..100; if (job.progress in 0..100) progress = job.progress }, ui.lp(MATCH, WRAP, top = 6))
                val row = ui.row()
                job.open?.let { open -> row.addView(ui.action("Abrir", primary = true) { dialog.dismiss(); open(); dismissJob(job) }, ui.lp(WRAP, dp(38), end = 8)) }
                if (job.state != "running") row.addView(ui.action("Dispensar") { dismissJob(job); dialog.dismiss(); if (synchronized(bgJobs) { bgJobs.isNotEmpty() }) jobsSheet() }, ui.lp(WRAP, dp(38)))
                if (row.childCount > 0) card.addView(row, ui.lp(top = 8))
                body.addView(card, ui.lp(bottom = 8))
            }
        }
    }

    // ───────────────────────── Image kit (local tools) ─────────────────────────

    /** Action bar over an image viewer: local tools, plus save/attach/share for generated results. */
    private fun imageToolbar(frame: FrameLayout, dialog: Dialog, name: String, load: () -> ByteArray, result: Boolean = false) {
        val row = ui.row().apply { setPadding(dp(10), dp(8), dp(10), dp(8)) }
        fun pill(label: String, action: () -> Unit) = row.addView(ui.pill(label, C.TX, 0xcc151922.toInt(), C.LINE2).apply {
            textSize = 13f; setPadding(dp(14), dp(9), dp(14), dp(9)); setOnClickListener { haptic(); action() }
        }, ui.lp(WRAP, WRAP, end = 8))
        if (result) {
            pill("＋ Anexar à mensagem") { attachGenerated(name, load); dialog.dismiss() }
            pill("⤓ Salvar na galeria") { saveToGallery(name, load) { ui.toast("Salva em Imagens › Codex Harness.") } }
            pill("↗ Compartilhar") { saveToGallery(name, load) { uri -> startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("image/png").putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), "Compartilhar imagem")) } }
        }
        pill("✂ Remover fundo") { runImageTool("remove-bg", name, load) }
        pill("⤢ Ampliar 4×") { runImageTool("upscale", name, load) }
        pill("Aa Ler texto") { runImageTool("ocr", name, load) }
        if (!result) pill("✂ Recorte fino") { runImageTool("remove-bg", name, load, quality = "fine") }
        frame.addView(HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(row) },
            FrameLayout.LayoutParams(MATCH, WRAP, Gravity.BOTTOM).apply { bottomMargin = dp(52) })
    }

    private fun runImageTool(op: String, name: String, load: () -> ByteArray, quality: String = "fast") {
        val title = mapOf("remove-bg" to (if (quality == "fine") "Recorte fino" else "Remover fundo"), "upscale" to "Ampliar 4×", "ocr" to "Ler texto")[op] ?: "Imagem"
        val job = startJob(title)
        worker.execute {
            val outcome = runCatching {
                val bytes = load()
                if (bytes.size > 18 * 1024 * 1024) error("A imagem passa de 18 MB.")
                var state = api.call("/api/local-tools/image", obj("op" to op, "quality" to quality, "name" to name, "data" to android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP)))
                val id = state.str("id")
                val deadline = System.currentTimeMillis() + 11 * 60_000
                while (state.str("status") in setOf("queued", "running") && System.currentTimeMillis() < deadline) {
                    Thread.sleep(900)
                    state = api.call("/api/local-tools/image/${enc(id)}")
                    val p = (state.optDouble("progress", 0.0) * 100).toInt()
                    jobUpdate(job, if (p in 1..99) p else -1, if (state.str("status") == "queued") "Na fila" else "Processando na VPS")
                }
                state
            }
            outcome.onFailure { jobFinish(job, false, it.message ?: "falha de conexão") }.onSuccess { state ->
                val r = state.optJSONObject("result") ?: JSONObject()
                when (state.str("status")) {
                    "completed" -> if (op == "ocr") { val text = r.str("text"); jobFinish(job, true, if (text.isBlank()) "nenhum texto encontrado" else "${text.length} caracteres") { ocrSheet(text) } }
                        else jobFinish(job, true, "${r.optInt("width")}×${r.optInt("height")} px") { showApiImage(r.str("apiPath"), "${if (op == "upscale") "Ampliada 4×" else "Sem fundo"} · ${r.optInt("width")}×${r.optInt("height")} px", result = true) }
                    "failed" -> jobFinish(job, false, state.str("error").ifBlank { "não deu certo" })
                    else -> jobFinish(job, false, "ainda processando; tente de novo em instantes")
                }
            }
        }
    }

    private fun ocrSheet(text: String) {
        ui.sheet("Texto da imagem") { body, dialog ->
            if (text.isBlank()) { body.addView(ui.text("Não encontrei texto nesta imagem.", 13.5f, C.TX2)); return@sheet }
            body.addView(ui.text(text, 13.5f, C.TX).apply { setTextIsSelectable(true); background = ui.shape(C.CARD, 12, 1, C.LINE); setPadding(dp(12), dp(10), dp(12), dp(10)) })
            val row = ui.row()
            row.addView(ui.action("Copiar") { copyText(text) }, ui.lp(0, dp(44), 1f, end = 8))
            row.addView(ui.action("Colocar na mensagem", primary = true) {
                dialog.dismiss()
                if (::composer.isInitialized && tab == TAB_CHAT) { composer.append(if (composer.text.isBlank()) text else "\n$text"); composer.requestFocus() }
                else { copyText(text); ui.toast("Abra uma conversa: o texto foi copiado.") }
            }, ui.lp(0, dp(44), 1f))
            body.addView(row, ui.lp(top = 12))
        }
    }

    private fun attachGenerated(name: String, load: () -> ByteArray) {
        worker.execute {
            val outcome = runCatching { load() }
            runOnUiThread {
                outcome.onFailure { ui.toast("Não consegui baixar a imagem: ${it.message}") }
                outcome.onSuccess { bytes ->
                    if (attachments.size >= 12) { ui.toast("Limite de 12 anexos por mensagem."); return@onSuccess }
                    attachments += Attachment(name.substringBeforeLast('.') + ".png", "image/png", android.util.Base64.encodeToString(bytes, android.util.Base64.NO_WRAP), true, bytes.size.toLong())
                    if (tab == TAB_CHAT && ::attachmentStrip.isInitialized) drawAttachments()
                    ui.toast("Imagem anexada à próxima mensagem.")
                }
            }
        }
    }

    private fun saveToGallery(name: String, load: () -> ByteArray, done: (Uri) -> Unit) {
        worker.execute {
            val outcome = runCatching {
                val bytes = load()
                val values = android.content.ContentValues().apply {
                    put(android.provider.MediaStore.Images.Media.DISPLAY_NAME, name.substringBeforeLast('.') + ".png")
                    put(android.provider.MediaStore.Images.Media.MIME_TYPE, "image/png")
                    if (Build.VERSION.SDK_INT >= 29) put(android.provider.MediaStore.Images.Media.RELATIVE_PATH, "Pictures/Codex Harness")
                }
                val uri = contentResolver.insert(android.provider.MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: error("A galeria recusou o arquivo.")
                contentResolver.openOutputStream(uri)?.use { it.write(bytes) } ?: error("Não consegui gravar.")
                uri
            }
            runOnUiThread { outcome.onSuccess(done).onFailure { ui.toast("Não consegui salvar: ${it.message}") } }
        }
    }

    private fun showImage(path: String, caption: String) = showApiImage(localUrl(path), caption)

    /** Full-screen image with pinch zoom and double tap; one tap toggles the caption. */
    private fun showApiImage(apiPath: String, caption: String, bitmap: Bitmap? = null, result: Boolean = false) = fullscreen { frame, dialog ->
        lateinit var label: TextView
        val image = ZoomImageView(this) { label.visibility = if (label.visibility == View.VISIBLE) View.GONE else View.VISIBLE }.apply { contentDescription = caption }
        frame.addView(image, FrameLayout.LayoutParams(MATCH, MATCH))
        label = ui.text(caption.ifBlank { "Toque duas vezes para ampliar" }, 13f, C.TX2).apply { setPadding(dp(16), dp(12), dp(16), dp(24)); setBackgroundColor(0x99000000.toInt()) }
        frame.addView(label, FrameLayout.LayoutParams(MATCH, WRAP, Gravity.BOTTOM))
        if (bitmap != null) image.setImageBitmap(bitmap) else loadApiImage(apiPath, image)
        if (apiPath.isNotBlank()) {
            val name = Uri.decode(apiPath.substringAfterLast('/').substringBefore('?')).substringAfterLast('/').substringAfterLast("path=").ifBlank { "imagem.png" }
            imageToolbar(frame, dialog, name, { api.bytes(apiPath) }, result)
        }
    }

    /**
     * In-app file viewer: images (zoom), PDF (pages rendered natively), text and code; anything else
     * shows its details. Bytes come from the composer (not sent yet) or from the server.
     */
    private fun previewFile(name: String, mime: String, load: () -> ByteArray) = fullscreen { frame, dialog ->
        val column = ui.column()
        val head = ui.column().apply { setPadding(dp(16), dp(14), dp(60), dp(10)) }
        head.addView(ui.text(name, 15f, bold = true).apply { maxLines = 2 })
        val meta = ui.text(mime, 11.5f, C.TX3)
        head.addView(meta)
        column.addView(head)
        val area = FrameLayout(this)
        column.addView(area, ui.lp(MATCH, 0, 1f))
        area.addView(ProgressBar(this), FrameLayout.LayoutParams(WRAP, WRAP, Gravity.CENTER))
        frame.addView(column, FrameLayout.LayoutParams(MATCH, MATCH))
        if (mime.startsWith("image/")) imageToolbar(frame, dialog, name, load)
        val lower = name.lowercase()
        val isText = mime.startsWith("text/") || mime in setOf("application/json", "application/xml", "application/javascript", "application/x-sh") ||
            Regex("\\.(txt|md|json|csv|log|kt|kts|java|js|mjs|ts|tsx|jsx|py|sh|yml|yaml|xml|html|css|sql|gradle|env|ini|toml)$").containsMatchIn(lower)
        worker.execute {
            val result = runCatching {
                val bytes = load()
                when {
                    mime.startsWith("image/") -> decodeSampled(bytes, 2400) ?: error("Imagem inválida.")
                    mime == "application/pdf" || lower.endsWith(".pdf") -> renderPdf(bytes)
                    isText -> String(bytes, Charsets.UTF_8).let { if (it.length > 300_000) it.take(300_000) + "\n\n… (cortado)" else it }
                    else -> bytes.size
                } to bytes.size
            }
            runOnUiThread {
                area.removeAllViews()
                result.onFailure { area.addView(ui.text("Não consegui abrir: ${it.message}", 14f, C.RED).apply { setPadding(dp(16), dp(16), dp(16), dp(16)) }) }
                result.onSuccess { (content, size) ->
                    meta.text = "$mime · ${size / 1024} KB"
                    when (content) {
                        is Bitmap -> area.addView(ZoomImageView(this) {}.apply { setImageBitmap(content) }, FrameLayout.LayoutParams(MATCH, MATCH))
                        is String -> area.addView(ScrollView(this).apply { addView(HorizontalScrollView(this@MainActivity).apply { addView(ui.text(content, 12.5f, 0xffc9cfdb.toInt(), mono = true).apply { setTextIsSelectable(true); setPadding(dp(14), dp(8), dp(14), dp(30)) }) }) }, FrameLayout.LayoutParams(MATCH, MATCH))
                        is List<*> -> {
                            val pages = ui.column().apply { setPadding(dp(10), 0, dp(10), dp(30)) }
                            content.filterIsInstance<Bitmap>().forEachIndexed { i, page ->
                                pages.addView(ImageView(this).apply { setImageBitmap(page); adjustViewBounds = true; setBackgroundColor(Color.WHITE); setOnClickListener { showApiImage("", "$name · página ${i + 1}", page) } }, ui.lp(bottom = 10))
                            }
                            if (content.size >= 30) pages.addView(ui.text("Mostrando as 30 primeiras páginas.", 12f, C.TX3))
                            area.addView(ScrollView(this).apply { addView(pages) }, FrameLayout.LayoutParams(MATCH, MATCH))
                        }
                        else -> area.addView(ui.column().apply {
                            gravity = Gravity.CENTER; setPadding(dp(30), 0, dp(30), 0)
                            addView(ui.text("📄", 44f).apply { gravity = Gravity.CENTER })
                            addView(ui.text("Sem prévia para este tipo de arquivo.", 14f, C.TX2).apply { gravity = Gravity.CENTER }, ui.lp(top = 10))
                            addView(ui.text("Ele vai anexado normalmente; o agente lê o arquivo no servidor.", 12.5f, C.TX3).apply { gravity = Gravity.CENTER }, ui.lp(top = 4))
                        }, FrameLayout.LayoutParams(MATCH, MATCH))
                    }
                }
            }
        }
    }

    private fun renderPdf(bytes: ByteArray): List<Bitmap> {
        val file = java.io.File(cacheDir, "preview-${System.nanoTime()}.pdf")
        file.writeBytes(bytes)
        try {
            android.os.ParcelFileDescriptor.open(file, android.os.ParcelFileDescriptor.MODE_READ_ONLY).use { fd ->
                android.graphics.pdf.PdfRenderer(fd).use { pdf ->
                    val width = resources.displayMetrics.widthPixels - dp(20)
                    return (0 until minOf(pdf.pageCount, 30)).map { index ->
                        pdf.openPage(index).use { page ->
                            val height = (width.toFloat() * page.height / page.width).toInt()
                            Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { bmp ->
                                bmp.eraseColor(Color.WHITE)
                                page.render(bmp, null, null, android.graphics.pdf.PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
                            }
                        }
                    }
                }
            }
        } finally { file.delete() }
    }

    private fun showPreview(path: String, label: String) = showWeb(BASE + localUrl(path), label)

    /** The server's preview CSP continues to isolate HTML from the Harness session. */
    private fun showWeb(url: String, title: String) {
        CookieManager.getInstance().apply { setAcceptCookie(true); api.sessionCookie().takeIf { it.isNotEmpty() }?.let { setCookie(ORIGIN, it) }; flush() }
        val dialog = Dialog(this, android.R.style.Theme_Black_NoTitleBar_Fullscreen)
        val web = WebView(this).apply {
            @Suppress("SetJavaScriptEnabled")
            settings.javaScriptEnabled = true
            settings.useWideViewPort = true; settings.loadWithOverviewMode = false
            settings.builtInZoomControls = true; settings.displayZoomControls = false
            settings.allowFileAccess = false; settings.allowContentAccess = false
            setInitialScale(100)
            setBackgroundColor(C.BG)
            webViewClient = object : android.webkit.WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: android.webkit.WebResourceRequest): Boolean {
                    val target = request.url
                    if (target.scheme == "https" && target.host == Uri.parse(ORIGIN).host) return false
                    if (target.scheme == "https" || target.scheme == "http") openLink(target.toString())
                    return true
                }
            }
        }
        val column = ui.column().apply { setBackgroundColor(C.BG) }
        val toolbar = ui.row().apply { setPadding(dp(8), dp(6), dp(8), dp(6)) }
        toolbar.addView(ui.iconButton(R.drawable.ic_back, "Voltar na prévia") { if (web.canGoBack()) web.goBack() else dialog.dismiss() }, ui.lp(dp(42), dp(42)))
        toolbar.addView(ui.text(title, 14f, C.TX, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END; setPadding(dp(8), 0, dp(8), 0) }, ui.lp(0, WRAP, 1f))
        toolbar.addView(ui.iconButton(R.drawable.ic_refresh, "Recarregar prévia") { web.reload() }, ui.lp(dp(42), dp(42)))
        toolbar.addView(ui.text("✕", 20f, C.TX).apply { gravity = Gravity.CENTER; contentDescription = "Fechar prévia"; setOnClickListener { dialog.dismiss() } }, ui.lp(dp(42), dp(42)))
        column.addView(toolbar)
        column.addView(web, ui.lp(MATCH, 0, 1f))
        dialog.setContentView(column)
        dialog.setOnKeyListener { _, keyCode, event ->
            if (keyCode == android.view.KeyEvent.KEYCODE_BACK && event.action == android.view.KeyEvent.ACTION_UP) {
                if (web.canGoBack()) web.goBack() else dialog.dismiss()
                true
            } else keyCode == android.view.KeyEvent.KEYCODE_BACK
        }
        dialog.setOnDismissListener { web.stopLoading(); (web.parent as? android.view.ViewGroup)?.removeView(web); web.destroy() }
        dialog.show()
        web.loadUrl(url)
    }

    // ───────────────────────── Projects tab ─────────────────────────

    private fun projectsTab() {
        val root = page()
        root.addView(header("Codex Web Harness", "Projetos", ui.iconButton(R.drawable.ic_plus, "Nova conversa") { newConversationSheet() }))
        val tools = ui.column().apply { setPadding(dp(14), 0, dp(14), dp(8)) }
        val search = ui.field("Buscar conversas…").apply {
            setText(query); imeOptions = EditorInfo.IME_ACTION_SEARCH
            setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.ic_search, 0, 0, 0); compoundDrawablePadding = dp(8)
            compoundDrawablesRelative[0]?.setTint(C.TX3)
            setOnEditorActionListener { _, _, _ -> query = text.toString().trim(); show(TAB_PROJECTS); true }
        }
        val newActions = ui.row()
        newActions.addView(ui.action("+ Nova conversa") { newConversationSheet() }, ui.lp(0, dp(44), 1f, end = 6))
        newActions.addView(ui.action("+ Novo projeto") { createProjectSheet() }, ui.lp(0, dp(44), 1f))
        tools.addView(newActions, ui.lp(bottom = 10))
        tools.addView(search)
        tools.addView(ui.segmented(listOf("Recentes", "Arquivadas"), if (archived) 1 else 0) { archived = it == 1; show(TAB_PROJECTS) }, ui.lp(top = 10))
        root.addView(tools)
        val list = ui.column().apply { setPadding(dp(14), dp(4), dp(14), dp(20)) }
        val semanticBox = ui.column().apply { setPadding(dp(14), 0, dp(14), 0) }
        root.addView(ScrollView(this).apply { addView(ui.column().apply { addView(semanticBox); addView(list) }) }, ui.lp(MATCH, 0, 1f))
        if (query.isNotBlank()) semanticResults(semanticBox, query)
        val cacheKey = "$archived|$query"
        val cached = projectsCache?.takeIf { it.first == cacheKey }
        if (cached != null) renderProjects(list, cached.second, cached.third) // instant; refreshed below
        else list.addView(ui.text("Carregando…", 13.5f, C.TX3))
        request({
            // Both lists in parallel.
            val folders = java.util.concurrent.CompletableFuture.supplyAsync { api.call("/api/projects").optJSONArray("projects").objects() }
            val threads = api.call("/api/threads?archived=$archived&search=${enc(query)}").optJSONArray("threads").objects()
            threads to folders.get()
        }, onError = { if (cached == null) { list.removeAllViews(); list.addView(ui.text(it, 13.5f, C.RED)) } }) { (threads, folders) ->
            val signature = threads.toString() + folders.toString()
            if (cached != null && signature == projectsSignature) return@request
            projectsCache = Triple(cacheKey, threads, folders); projectsSignature = signature
            renderProjects(list, threads, folders)
        }
    }

    private var projectsCache: Triple<String, List<JSONObject>, List<JSONObject>>? = null
    private var projectsSignature = ""

    private fun renderProjects(list: LinearLayout, threads: List<JSONObject>, folders: List<JSONObject>) {
        run {
            projects = folders
            rememberTitles(threads.associate { it.str("id") to (it.str("name").ifBlank { it.str("preview") }) }.filterValues { it.isNotBlank() })
            list.removeAllViews()
            if (threads.isEmpty() && folders.isEmpty()) list.addView(ui.text(if (query.isEmpty()) "Nenhuma conversa ainda." else "Nada encontrado para \"$query\".", 14f, C.TX3), ui.lp(top = 20))
            val used = mutableSetOf<String>()
            val groups = folders.mapNotNull { p ->
                val ids = p.optJSONArray("threadIds").strings().toSet()
                val inside = threads.filter { it.str("id") in ids || (it.str("cwd").isNotBlank() && it.str("cwd") == p.str("cwd")) }.filter { used.add(it.str("id")) }
                if (inside.isEmpty() && (archived || query.isNotBlank())) null else p to inside
            }.sortedByDescending { (_, t) -> t.maxOfOrNull { it.optDouble("updatedAt", 0.0) } ?: 0.0 }
            val loose = threads.filter { it.str("id") !in used }
            pinnedIds.clear(); pinnedIds += threads.filter { isPinned(it) }.map { it.str("id") }
            val pinnedThreads = threads.filter { isPinned(it) }
            if (pinnedThreads.isNotEmpty() && !archived) {
                list.addView(ui.caption("Fixadas"), ui.lp(top = 4, bottom = 6))
                val box = ui.card(C.CARD, C.LINE, 16, 0)
                pinnedThreads.forEachIndexed { i, t -> if (i > 0) box.addView(View(this).apply { setBackgroundColor(C.LINE) }, ui.lp(MATCH, 1, start = 12, end = 12)); box.addView(threadRow(t)) }
                list.addView(box, ui.lp(bottom = 12))
            }
            if (threadId.isNotEmpty() && !archived) threads.firstOrNull { it.str("id") == threadId }?.let { current ->
                list.addView(ui.caption("Aberta"), ui.lp(top = 4, bottom = 6))
                list.addView(threadRow(current, highlight = true).apply { background = ui.shape(0xff161a26.toInt(), 14, 1, 0xff33406a.toInt()) }, ui.lp(bottom = 12))
            }
            for ((project, inside) in groups) projectCard(list, project.str("name").ifBlank { project.str("cwd").substringAfterLast('/') }, inside, project.str("cwd"))
            if (loose.isNotEmpty()) projectCard(list, "Sem projeto", loose)
            val footer = ui.card(C.CARD, C.LINE, 16, 10).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER_VERTICAL }
            footer.addView(ui.text("C", 14f, Color.WHITE, bold = true).apply { gravity = Gravity.CENTER; background = android.graphics.drawable.GradientDrawable().apply { shape = android.graphics.drawable.GradientDrawable.OVAL; setColor(0xff4b3fb5.toInt()) } }, ui.lp(dp(32), dp(32), end = 10))
            val names = ui.column()
            names.addView(ui.text("Conta Codex", 13.5f, bold = true)); names.addView(ui.text("Acesso privado", 11.5f, C.TX3))
            footer.addView(names, ui.lp(0, WRAP, 1f))
            footer.addView(ui.pill("Sair").apply { setOnClickListener { logout() } })
            list.addView(footer, ui.lp(top = 12))
        }
    }

    private fun projectCard(list: LinearLayout, name: String, threads: List<JSONObject>, cwd: String = "") {
        val key = "open:$name"
        var open = prefs.getBoolean(key, threads.size <= 4 || name == projectFor(threadCwd))
        val card = ui.card(C.CARD, C.LINE, 16, 0)
        val head = ui.row().apply { setPadding(dp(12), dp(11), dp(12), dp(11)) }
        head.addView(ImageView(this).apply { setImageResource(R.drawable.ic_folder); setColorFilter(if (threads.any { it.optJSONObject("status")?.str("type") == "active" }) C.LAV else C.TX2) }, ui.lp(dp(20), dp(20), end = 10))
        head.addView(ui.text(name, 14f, bold = true).apply { maxLines = 1 }, ui.lp(0, WRAP, 1f))
        if (threads.any { it.optJSONObject("status")?.str("type") == "active" }) head.addView(ui.dot(C.LAV), ui.lp(dp(7), dp(7), end = 8))
        head.addView(ui.text("${threads.size}", 12f, C.TX3), ui.lp(WRAP, WRAP, end = 6))
        val arrow = ui.text(if (open) "⌃" else "⌄", 14f, C.TX3)
        head.addView(arrow)
        card.addView(head)
        val rows = ui.column()
        threads.sortedByDescending { it.optDouble("updatedAt", 0.0) }.forEach { t ->
            rows.addView(View(this).apply { setBackgroundColor(C.LINE) }, ui.lp(MATCH, 1, start = 12, end = 12))
            rows.addView(threadRow(t))
        }
        if (cwd.isNotEmpty() && !archived) rows.addView(ui.action("+ Conversa neste projeto") { newConversationSheet(cwd) }, ui.lp(MATCH, dp(42), start = 10, end = 10, bottom = 8, top = 8))
        rows.visibility = if (open) View.VISIBLE else View.GONE
        card.addView(rows)
        head.setOnClickListener { open = !open; prefs.edit().putBoolean(key, open).apply(); rows.visibility = if (open) View.VISIBLE else View.GONE; arrow.text = if (open) "⌃" else "⌄" }
        list.addView(card, ui.lp(bottom = 10))
    }

    private fun threadRow(t: JSONObject, highlight: Boolean = false): View {
        val title = t.str("name").ifBlank { t.str("preview") }.ifBlank { "Conversa sem título" }
        val box = ui.row().apply { setPadding(dp(14), dp(10), dp(12), dp(10)) }
        val active = t.optJSONObject("status")?.str("type") == "active"
        box.addView(ui.dot(if (active) C.LAV else if (highlight) C.GREEN else 0xff3a3f4a.toInt(), 7).also { if (active) pulse(it) }, ui.lp(dp(7), dp(7), end = 10))
        val texts = ui.column()
        texts.addView(ui.text(title, 13.5f, if (highlight) C.TX else C.TX).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END })
        val updated = t.optDouble("updatedAt", 0.0)
        val acc = if (active) activeThreadLabel(t) else account(t.str("accountId"))?.str("label") ?: t.str("model")
        val tags = t.optJSONObject("localSummary")?.optJSONArray("tags").strings().joinToString(" ") { "#$it" }
        texts.addView(ui.text(listOf(if (active) "respondendo" else "", if (updated > 0) ago((updated * 1000).toLong()) else "", acc, tags).filter { it.isNotBlank() }.joinToString(" · "), 11f, C.TX3).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 1))
        box.addView(texts, ui.lp(0, WRAP, 1f))
        box.setOnClickListener { openThread(t.str("id"), title, t.str("cwd"), t.str("accountId")) }
        box.setOnLongClickListener {
            haptic(HapticFeedbackConstants.LONG_PRESS)
            val id = t.str("id")
            ui.sheet(title) { body, dialog ->
                menuOption(body, "Abrir", "Continuar esta conversa") { dialog.dismiss(); openThread(id, title, t.str("cwd"), t.str("accountId")) }
                menuOption(body, if (isPinned(t)) "Desafixar" else "Fixar", if (isPinned(t)) "Tirar da seção Fixadas" else "Manter no topo, na seção Fixadas") { dialog.dismiss(); setPinned(id, !isPinned(t)) }
                menuOption(body, "Resumo", "Ver ou gerar o resumo com o assistente local") { dialog.dismiss(); summarySheet(id, title) }
                menuOption(body, "Renomear", "Alterar o título") { dialog.dismiss(); renameThread(id, title) { show(TAB_PROJECTS) } }
                menuOption(body, if (archived) "Desarquivar" else "Arquivar", if (archived) "Voltar para as recentes" else "Retirar das recentes") { dialog.dismiss(); request({ api.call("/api/threads/${enc(id)}/${if (archived) "unarchive" else "archive"}", JSONObject()) }) { show(TAB_PROJECTS) } }
                menuOption(body, "Excluir", "Apagar a conversa de vez") { dialog.dismiss(); deleteThread(id, title) }
            }; true
        }
        return box
    }

    private fun generateImageSheet(initial: String = "") {
        ui.sheet("Gerar imagem (experimental)") { body, dialog ->
            body.addView(ui.text("Roda na sua VPS (SD-Turbo): bom para rascunhos de ícones, ilustrações e ideias. Descreva em português; o assistente local prepara o pedido. Leva cerca de 30 s a 1 min.", 12f, C.TX2), ui.lp(bottom = 10))
            val field = ui.field("Ex.: ícone minimalista de foguete roxo, fundo branco", multi = true).apply { setText(initial); minLines = 2 }
            body.addView(field)
            var size = 512
            val sizes = ui.column()
            fun drawSizes() { sizes.removeAllViews(); sizes.addView(ui.flow(listOf(384 to "Rápido 384", 512 to "Padrão 512", 640 to "Maior 640").map { (v, l) -> ui.choice(l, size == v) { size = v; drawSizes() } })) }
            drawSizes()
            body.addView(sizes, ui.lp(top = 10))
            body.addView(ui.action("✦  Gerar", primary = true) {
                val prompt = field.text.toString().trim()
                if (prompt.isEmpty()) { ui.toast("Descreva a imagem."); return@action }
                dialog.dismiss(); runGenerate(prompt, size)
            }, ui.lp(MATCH, dp(48), top = 14))
        }
    }

    private fun runGenerate(prompt: String, size: Int) {
        val job = startJob("Gerar imagem")
        jobUpdate(job, -1, prompt.take(80))
        worker.execute {
            val outcome = runCatching {
                var state = api.call("/api/local-tools/generate", obj("prompt" to prompt, "size" to size))
                val id = state.str("id")
                val deadline = System.currentTimeMillis() + 8 * 60_000
                while (state.str("status") in setOf("queued", "running") && System.currentTimeMillis() < deadline) {
                    Thread.sleep(1000)
                    state = api.call("/api/local-tools/image/${enc(id)}")
                    val p = (state.optDouble("progress", 0.0) * 100).toInt()
                    jobUpdate(job, if (p in 20..99) p else -1, when { state.str("status") == "queued" -> "Na fila"; p < 20 -> "Preparando o pedido"; else -> "Desenhando" })
                }
                state
            }
            outcome.onFailure { jobFinish(job, false, it.message ?: "falha de conexão") }.onSuccess { state ->
                val r = state.optJSONObject("result") ?: JSONObject()
                if (state.str("status") == "completed") jobFinish(job, true, "imagem pronta") { showApiImage(r.str("apiPath"), "Gerada no servidor · ${r.optInt("width")} px", result = true) }
                else jobFinish(job, false, state.str("error").ifBlank { "ainda processando; tente de novo em instantes" })
            }
        }
    }

    // ───────────────────────── Skills (review before install) ─────────────────────────

    private fun riskLabel(level: String) = mapOf("none" to "Sem alertas", "low" to "Risco baixo", "medium" to "Risco médio", "high" to "Risco alto")[level] ?: level
    private fun riskColor(level: String) = when (level) { "high" -> C.RED; "medium" -> C.AMBER; "low" -> C.TX2; else -> C.GREEN }
    private fun skillStatus(status: String) = mapOf("pending" to "Aguardando revisão", "approved" to "Ativa", "disabled" to "Desativada")[status] ?: status

    private fun skillsSheet() {
        ui.sheet("Skills") { body, dialog ->
            body.addView(ui.text("Skills são instruções especializadas (e às vezes scripts) que os agentes seguem. Toda skill importada fica em quarentena até você revisar e aprovar.", 12f, C.TX2), ui.lp(bottom = 10))
            body.addView(ui.caption("Importar do GitHub"), ui.lp(bottom = 6))
            val url = ui.field("https://github.com/dono/repo/tree/main/pasta")
            body.addView(url)
            val list = ui.column()
            fun load() {
                request({ api.call("/api/skills").optJSONArray("skills").objects() }, onError = { list.removeAllViews(); list.addView(ui.text(it, 13f, C.RED)) }, scoped = false) { skills ->
                    if (!dialog.isShowing) return@request
                    list.removeAllViews()
                    if (skills.isEmpty()) list.addView(ui.text("Nenhuma skill ainda.", 13f, C.TX3))
                    skills.forEach { s ->
                        val card = ui.card(C.CARD, if (s.str("status") == "pending") 0xff6b5420.toInt() else C.LINE, 14, 12)
                        val head = ui.row()
                        head.addView(ui.text(s.str("name"), 14.5f, bold = true), ui.lp(0, WRAP, 1f))
                        head.addView(ui.text(skillStatus(s.str("status")), 11f, if (s.str("status") == "pending") C.AMBER else if (s.str("status") == "approved") C.GREEN else C.TX3))
                        card.addView(head)
                        val risk = s.optJSONObject("risk")?.str("level").orEmpty()
                        card.addView(ui.text(riskLabel(risk), 11.5f, riskColor(risk), bold = true), ui.lp(top = 2))
                        card.addView(ui.text(s.str("description").ifBlank { "Sem descrição." }, 12.5f, C.TX2).apply { maxLines = 3; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(top = 4))
                        card.setOnClickListener { skillReview(s.str("id")) { load() } }
                        list.addView(card, ui.lp(bottom = 8))
                    }
                }
            }
            body.addView(ui.action("Importar", primary = true) {
                val link = url.text.toString().trim(); if (link.isEmpty()) return@action
                ui.toast("Baixando do GitHub…")
                request({ api.call("/api/skills/import", obj("type" to "github", "url" to link)).optJSONArray("skills").objects() }, scoped = false) { imported ->
                    url.text.clear(); ui.toast("${imported.size} skill(s) importada(s) — revise antes de ativar."); load()
                    imported.singleOrNull()?.let { skillReview(it.str("id")) { load() } }
                }
            }, ui.lp(MATCH, dp(44), top = 8))
            body.addView(ui.action("✎ Colar ou escrever um SKILL.md") { skillPaste { load() } }, ui.lp(MATCH, dp(42), top = 8))
            body.addView(ui.caption("Biblioteca"), ui.lp(top = 14, bottom = 6))
            body.addView(list)
            body.addView(ui.caption("Já instaladas nas contas"), ui.lp(top = 16, bottom = 4))
            body.addView(ui.text("Skills que o Claude e o Codex já têm (da nuvem da conta ou instaladas à mão). Cada plataforma só usa as suas; trazer para a biblioteca permite levar uma skill para os outros agentes, com revisão.", 11.5f, C.TX3), ui.lp(bottom = 6))
            val found = ui.column(); body.addView(found)
            fun discover() {
                request({ api.call("/api/skills/discover") }, onError = { found.removeAllViews(); found.addView(ui.text(it, 12f, C.RED)) }, scoped = false) { data ->
                    if (!dialog.isShowing) return@request
                    found.removeAllViews()
                    data.optJSONArray("skills").objects().forEach { s ->
                        val card = ui.card(C.CARD, C.LINE, 12, 10)
                        val head = ui.row()
                        head.addView(ui.text(s.str("name"), 13.5f, bold = true), ui.lp(0, WRAP, 1f))
                        head.addView(ui.text(if (s.str("agent") == "claude") "Claude" else "Codex", 11f, C.TX3))
                        card.addView(head)
                        val notes = listOfNotNull(s.str("origin"), s.str("license").takeIf { it.isNotBlank() }, if (s.optBoolean("restricted")) "licença restrita: uso só na plataforma de origem" else null, s.str("needs").takeIf { it.isNotBlank() }?.let { "⚠ $it" }, if (s.optBoolean("inLibrary")) "já na biblioteca" else null)
                        card.addView(ui.text(notes.joinToString(" · "), 11f, C.TX3), ui.lp(top = 2))
                        if (!s.optBoolean("inLibrary") && !s.optBoolean("restricted")) card.addView(ui.action("Trazer para a biblioteca") {
                            request({ api.call("/api/skills/import", obj("type" to "local", "path" to s.str("path"))).optJSONArray("skills").objects() }, scoped = false) { r ->
                                ui.toast("Trazida — revise antes de ativar para outros agentes."); load(); discover()
                                r.firstOrNull()?.let { skillReview(it.str("id")) { load() } }
                            }
                        }, ui.lp(MATCH, dp(38), top = 6))
                        found.addView(card, ui.lp(bottom = 6))
                    }
                    val connectors = data.optJSONArray("connectors").objects()
                    if (connectors.isNotEmpty()) found.addView(ui.text("Conectores e servidores MCP (presos ao login de cada plataforma; não dá para copiar): " + connectors.joinToString(", ") { "${it.str("name")} (${if (it.str("agent") == "claude") "Claude" else "Codex"})" }, 11f, C.TX3), ui.lp(top = 6))
                }
            }
            load(); discover()
        }
    }

    private fun skillPaste(done: () -> Unit) {
        ui.sheet("Nova skill") { body, dialog ->
            body.addView(ui.text("Cole um SKILL.md completo ou escreva as instruções e dê um nome.", 12f, C.TX2), ui.lp(bottom = 8))
            val name = ui.field("Nome (ex.: modo-economico)"); body.addView(name)
            val desc = ui.field("Quando usar (descrição curta)"); body.addView(desc, ui.lp(top = 8))
            val text = ui.field("Instruções…", multi = true).apply { minLines = 6 }; body.addView(text, ui.lp(top = 8))
            body.addView(ui.action("Importar para revisão", primary = true) {
                request({ api.call("/api/skills/import", obj("type" to "text", "name" to name.text.toString(), "description" to desc.text.toString(), "text" to text.text.toString())).optJSONArray("skills").objects() }, scoped = false) { s ->
                    dialog.dismiss(); done(); s.firstOrNull()?.let { skillReview(it.str("id"), done) }
                }
            }, ui.lp(MATCH, dp(46), top = 12))
        }
    }

    private fun skillReview(id: String, after: () -> Unit) {
        fullscreen { frame, dialog ->
            val col = ui.column().apply { setPadding(dp(18), dp(52), dp(18), dp(24)) }
            frame.addView(ScrollView(this).apply { addView(col) }, FrameLayout.LayoutParams(MATCH, MATCH))
            fun draw() {
                request({ api.call("/api/skills/${enc(id)}").getJSONObject("skill") }, onError = { col.removeAllViews(); col.addView(ui.text(it, 13f, C.RED)) }, scoped = false) { s ->
                    if (!dialog.isShowing) return@request
                    col.removeAllViews()
                    col.addView(ui.text(s.str("name"), 20f, bold = true))
                    val risk = s.optJSONObject("risk")?.str("level").orEmpty()
                    col.addView(ui.text("${skillStatus(s.str("status"))} · ${riskLabel(risk)}", 12.5f, riskColor(risk), bold = true), ui.lp(top = 4))
                    col.addView(ui.text(s.str("description"), 13f, C.TX2), ui.lp(top = 6))
                    col.addView(ui.caption("Alertas automáticos"), ui.lp(top = 14, bottom = 6))
                    val findings = s.optJSONArray("findings").objects()
                    if (findings.isEmpty()) col.addView(ui.text("Nenhum alerta.", 12.5f, C.TX3))
                    findings.forEach { f ->
                        col.addView(ui.text("● ${f.str("label")}\n   ${f.str("file")}${if (f.optInt("line") > 0) ":${f.optInt("line")}" else ""}${f.str("excerpt").takeIf { it.isNotBlank() }?.let { "\n   $it" } ?: ""}", 12f, riskColor(f.str("level"))), ui.lp(bottom = 6))
                    }
                    col.addView(ui.caption("Parecer do assistente local"), ui.lp(top = 10, bottom = 6))
                    val review = ui.column(); col.addView(review)
                    when {
                        s.str("review").isNotBlank() -> md.render(s.str("review"), review, 13.5f)
                        s.optBoolean("reviewing") -> { review.addView(ui.text("Analisando… (atualiza sozinho)", 12.5f, C.TX3)); clock.postDelayed({ if (dialog.isShowing) draw() }, 4000) }
                        else -> review.addView(ui.text("Sem parecer (assistente local desligado ou indisponível).", 12.5f, C.TX3))
                    }
                    col.addView(ui.caption("Arquivos"), ui.lp(top = 10, bottom = 6))
                    s.optJSONArray("contents").objects().forEach { f ->
                        val out = ui.text(if (f.optBoolean("binary")) "(arquivo binário)" else f.str("text"), 11.5f, C.TX2, mono = true).apply {
                            setTextIsSelectable(true); background = ui.shape(0xff101113.toInt(), 8); setPadding(dp(8), dp(6), dp(8), dp(6))
                            visibility = if (f.str("path").equals("SKILL.md", true)) View.VISIBLE else View.GONE
                        }
                        col.addView(ui.text("▸ ${f.str("path")} · ${f.optInt("size")} bytes", 12.5f, C.TX).apply { setPadding(0, dp(6), 0, dp(6)); setOnClickListener { out.visibility = if (out.visibility == View.VISIBLE) View.GONE else View.VISIBLE } })
                        col.addView(out)
                    }
                    col.addView(ui.caption("Ativar para"), ui.lp(top = 12, bottom = 6))
                    val targets = s.optJSONObject("targets") ?: JSONObject()
                    val chosen = mutableMapOf("claude" to targets.optBoolean("claude", true), "codex" to targets.optBoolean("codex", true), "others" to targets.optBoolean("others", true))
                    val chips = ui.column()
                    fun drawChips() { chips.removeAllViews(); chips.addView(ui.flow(listOf("claude" to "Claude", "codex" to "Codex", "others" to "Outros (Antigravity…)").map { (k, l) -> ui.choice(l, chosen[k] == true) { chosen[k] = chosen[k] != true; drawChips() } })) }
                    drawChips(); col.addView(chips)
                    col.addView(ui.action(if (s.str("status") == "approved") "Salvar agentes" else "✓ Aprovar e ativar", primary = true) {
                        val go = {
                            request({ api.call("/api/skills/${enc(id)}/approve", obj("targets" to obj("claude" to chosen["claude"], "codex" to chosen["codex"], "others" to chosen["others"]))) }, scoped = false) { haptic(); ui.toast("Skill ativada."); dialog.dismiss(); after() }
                        }
                        if (risk == "high") HDialog(this).setTitle("Risco alto").setMessage("Esta skill tem alertas de risco alto. Tem certeza de que revisou os arquivos e quer ativá-la?").setPositiveButton("Ativar mesmo assim") { _, _ -> go() }.setNegativeButton("Cancelar", null).show() else go()
                    }, ui.lp(MATCH, dp(48), top = 14))
                    if (s.str("status") == "approved") col.addView(ui.action("Desativar") {
                        request({ api.call("/api/skills/${enc(id)}/status", obj("status" to "disabled")) }, scoped = false) { dialog.dismiss(); after() }
                    }, ui.lp(MATCH, dp(44), top = 8))
                    if (s.optJSONObject("source")?.str("type") == "github") col.addView(ui.action("Procurar atualização") {
                        request({ api.call("/api/skills/${enc(id)}/check-update", JSONObject()) }, scoped = false) { r ->
                            if (r.optBoolean("upToDate")) ui.toast("Já está na versão mais recente.")
                            else HDialog(this).setTitle("Atualização disponível · ${riskLabel(r.optJSONObject("risk")?.str("level").orEmpty())}")
                                .setMessage(r.str("diff").take(3000).ifBlank { "(sem diferenças de conteúdo)" })
                                .setPositiveButton("Aplicar e revisar") { _, _ -> request({ api.call("/api/skills/${enc(id)}/apply-update", JSONObject()) }, scoped = false) { draw() } }
                                .setNegativeButton("Agora não", null).show()
                        }
                    }, ui.lp(MATCH, dp(44), top = 8))
                    col.addView(ui.action("Recusar e remover") {
                        HDialog(this).setTitle("Remover a skill?").setMessage("Ela sai da biblioteca e de todos os agentes.")
                            .setPositiveButton("Remover") { _, _ -> request({ api.call("/api/skills/${enc(id)}", method = "DELETE") }, scoped = false) { dialog.dismiss(); after() } }
                            .setNegativeButton("Cancelar", null).show()
                    }, ui.lp(MATCH, dp(44), top = 8))
                }
            }
            draw()
        }
    }

    // ───────────────────────── Meeting minutes ─────────────────────────

    private var minutesStreamer: VoiceStreamer? = null

    /** Records a meeting (transcribed while recording) and turns it into an "ata". */
    private fun minutesRecorder() {
        if (checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.RECORD_AUDIO), ASK_MIC); ui.toast("Libere o microfone e toque de novo em Gravar ata."); return
        }
        if (minutesStreamer != null || voiceActive() || voice.recording || voiceConversation != null || conversationCapture != null) { ui.toast("Já existe uma gravação em andamento."); return }
        stopSpeaking()
        fullscreen { frame, dialog ->
            dialog.setCancelable(false)
            val col = ui.column().apply { gravity = Gravity.CENTER_HORIZONTAL; setPadding(dp(28), dp(60), dp(28), dp(28)) }
            col.addView(ui.text("Ata de reunião", 22f, bold = true))
            col.addView(ui.text("Deixe o celular perto de quem fala e o app aberto. A transcrição acontece enquanto grava (até 2 h).", 13f, C.TX2).apply { gravity = Gravity.CENTER }, ui.lp(top = 8))
            val dot = ui.dot(C.RED, 18).also { pulse(it) }
            col.addView(dot, ui.lp(dp(18), dp(18), top = 40))
            val timer = ui.text("0:00", 44f, C.TX, mono = true)
            col.addView(timer, ui.lp(WRAP, WRAP, top = 16))
            val status = ui.text("Conectando…", 13f, C.TX2).apply { gravity = Gravity.CENTER }
            col.addView(status, ui.lp(top = 8))
            val stopBtn = ui.action("■  Encerrar e gerar ata", primary = true) {}
            col.addView(stopBtn, ui.lp(MATCH, dp(54), top = 48))
            val cancelBtn = ui.action("Cancelar gravação") {}
            col.addView(cancelBtn, ui.lp(MATCH, dp(46), top = 10))
            frame.addView(ScrollView(this).apply { isFillViewport = true; addView(col) }, FrameLayout.LayoutParams(MATCH, MATCH))
            window.decorView.keepScreenOn = true

            val upload = Executors.newSingleThreadExecutor()
            var sessionId = ""; var uploadError = ""; var sent = 0; var ended = false
            val streamer = VoiceStreamer(
                onChunk = { seq, wav, final ->
                    upload.execute {
                        if (uploadError.isNotEmpty() || sessionId.isEmpty()) return@execute
                        runCatching {
                            api.call("/api/voice/sessions/${enc(sessionId)}/chunks", obj("seq" to seq, "mime" to "audio/wav", "final" to final, "data" to android.util.Base64.encodeToString(wav, android.util.Base64.NO_WRAP)))
                            if (final) api.call("/api/voice/sessions/${enc(sessionId)}/finish", JSONObject())
                            sent++
                        }.onFailure { uploadError = it.message ?: "falha de conexão" }
                    }
                },
                onLevel = { level -> runOnUiThread { dot.scaleX = 1f + level * 1.5f; dot.scaleY = 1f + level * 1.5f } },
                maxSeconds = 2 * 3600,
            )
            upload.execute { runCatching { sessionId = api.call("/api/voice/sessions", JSONObject()).str("id") }.onFailure { uploadError = it.message ?: "servidor indisponível" } }
            runCatching { streamer.start() }.onFailure { ui.toast("Microfone indisponível: ${it.message}"); dialog.dismiss(); window.decorView.keepScreenOn = false; return@fullscreen }
            minutesStreamer = streamer
            val tick = object : Runnable {
                override fun run() {
                    if (ended || !dialog.isShowing) return
                    val sec = streamer.elapsedMs / 1000
                    timer.text = if (sec >= 3600) "${sec / 3600}:${"%02d".format((sec % 3600) / 60)}:${"%02d".format(sec % 60)}" else "${sec / 60}:${"%02d".format(sec % 60)}"
                    status.text = if (uploadError.isNotEmpty()) "Problema de conexão: $uploadError" else "Gravando · ${sent} trecho${if (sent == 1) "" else "s"} enviado${if (sent == 1) "" else "s"} para transcrição"
                    if (!streamer.active) { finishMinutes(dialog, status, stopBtn, cancelBtn, upload) { sessionId } ; return }
                    clock.postDelayed(this, 500)
                }
            }
            clock.post(tick)
            stopBtn.setOnClickListener { haptic(); stopBtn.isEnabled = false; streamer.stop() } // the tick loop sees it stop and continues
            cancelBtn.setOnClickListener {
                HDialog(this).setTitle("Cancelar a gravação?").setMessage("O áudio e a transcrição desta reunião serão descartados.")
                    .setPositiveButton("Descartar") { _, _ ->
                        ended = true; streamer.cancel(); minutesStreamer = null; window.decorView.keepScreenOn = false
                        val id = sessionId; if (id.isNotEmpty()) worker.execute { runCatching { api.call("/api/voice/sessions/${enc(id)}", method = "DELETE") } }
                        upload.shutdown(); dialog.dismiss()
                    }.setNegativeButton("Continuar gravando", null).show()
            }
        }
    }

    private fun finishMinutes(dialog: Dialog, status: TextView, stopBtn: TextView, cancelBtn: TextView, upload: java.util.concurrent.ExecutorService, session: () -> String) {
        minutesStreamer = null
        window.decorView.keepScreenOn = false
        // The recorder closes right away; the minutes are written in the background (tray + "Abrir").
        runCatching { dialog.dismiss() }
        val job = startJob("Ata de reunião")
        jobUpdate(job, -1, "Enviando o final da gravação")
        upload.execute {
            val result = runCatching {
                val id = session().ifEmpty { error("A gravação não chegou ao servidor.") }
                var state = api.call("/api/local-tools/minutes", obj("sessionId" to id))
                val jobId = state.str("id")
                val deadline = System.currentTimeMillis() + 90 * 60_000
                while (state.str("status") !in setOf("completed", "failed") && System.currentTimeMillis() < deadline) {
                    jobUpdate(job, -1, state.str("progress").ifBlank { if (state.str("status") == "transcribing") "Terminando a transcrição" else "Escrevendo a ata" })
                    Thread.sleep(2000)
                    state = api.call("/api/local-tools/minutes/jobs/${enc(jobId)}")
                }
                if (state.str("status") != "completed") error(state.str("error").ifBlank { "A ata não ficou pronta a tempo." })
                api.call("/api/local-tools/minutes/${enc(state.str("minutesId"))}")
            }
            upload.shutdown()
            result.onSuccess { data -> jobFinish(job, true, data.str("title").ifBlank { "pronta" }) { minutesViewer(data) } }
                .onFailure { jobFinish(job, false, it.message ?: "não consegui gerar a ata") }
        }
    }

    private fun minutesViewer(data: JSONObject) {
        val markdown = data.str("markdown")
        fullscreen { frame, dialog ->
            val col = ui.column().apply { setPadding(dp(18), dp(52), dp(18), dp(24)) }
            md.render(markdown, col)
            val row1 = ui.row()
            row1.addView(ui.action("Copiar") { copyText(markdown) }, ui.lp(0, dp(44), 1f, end = 8))
            row1.addView(ui.action("Compartilhar") {
                startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_SUBJECT, data.str("title")).putExtra(Intent.EXTRA_TEXT, markdown), "Compartilhar ata"))
            }, ui.lp(0, dp(44), 1f))
            col.addView(row1, ui.lp(top = 18))
            col.addView(ui.action("Levar para a conversa", primary = true) {
                dialog.dismiss()
                if (::composer.isInitialized && tab == TAB_CHAT) { composer.append(if (composer.text.isBlank()) markdown else "\n\n$markdown"); composer.requestFocus() }
                else { copyText(markdown); ui.toast("Abra uma conversa: a ata foi copiada.") }
            }, ui.lp(MATCH, dp(46), top = 8))
            col.addView(ui.action("Ver transcrição completa") {
                ui.sheet("Transcrição") { body, _ -> body.addView(ui.text(data.str("transcript"), 13f, C.TX2).apply { setTextIsSelectable(true) }) }
            }, ui.lp(MATCH, dp(44), top = 8))
            frame.addView(ScrollView(this).apply { addView(col) }, FrameLayout.LayoutParams(MATCH, MATCH))
        }
    }

    private fun minutesList(target: LinearLayout) {
        request({ api.call("/api/local-tools/minutes").optJSONArray("items").objects() }, onError = {}, scoped = false) { items ->
            target.removeAllViews()
            if (items.isEmpty()) { target.addView(ui.text("Nenhuma ata ainda.", 12f, C.TX3)); return@request }
            items.take(8).forEach { m ->
                target.addView(ui.text("📝  ${m.str("title")} · ${ago(m.optLong("createdAt"))}", 12.5f, C.TX).apply {
                    setPadding(dp(4), dp(8), dp(4), dp(8))
                    setOnClickListener { request({ api.call("/api/local-tools/minutes/${enc(m.str("id"))}") }, scoped = false) { minutesViewer(it) } }
                })
            }
        }
    }

    // ───────────────────────── Local tools center ─────────────────────────

    private fun localToolsSheet() {
        ui.sheet("Ferramentas locais") { body, dialog ->
            body.addView(ui.text("Modelos que rodam na sua VPS: grátis, sem gastar créditos de IA. Carregam quando usados e liberam a memória depois.", 12.5f, C.TX2), ui.lp(bottom = 12))
            val content = ui.column()
            body.addView(content)
            content.addView(ui.text("Carregando…", 13f, C.TX3))
            fun load() {
                request({ api.call("/api/local-tools") }, onError = { content.removeAllViews(); content.addView(ui.text(it, 13f, C.RED)) }, scoped = false) { data ->
                    if (!dialog.isShowing) return@request
                    content.removeAllViews()
                    val settings = data.optJSONObject("settings") ?: JSONObject()
                    val enabled = settings.optJSONObject("enabled") ?: JSONObject()
                    fun save(patch: JSONObject) {
                        request({ api.call("/api/local-tools/settings", patch) }, scoped = false) { haptic(); load() }
                    }
                    // Preference the agents follow when choosing between local tools and doing it themselves.
                    content.addView(ui.caption("Preferência para os agentes"), ui.lp(bottom = 6))
                    content.addView(ui.segmented(listOf("Econômico", "Qualidade"), if (settings.str("mode") == "qualidade") 1 else 0) {
                        save(obj("mode" to if (it == 1) "qualidade" else "economico"))
                    })
                    content.addView(ui.text(if (settings.str("mode") == "qualidade") "Claude e Codex fazem eles mesmos; usam as ferramentas locais só se você pedir (“usa o local”)." else "Para tarefas simples, Claude e Codex preferem as ferramentas locais. Diga “capricha” para pedir que façam eles mesmos.", 11.5f, C.TX3), ui.lp(top = 6, bottom = 14))

                    data.optJSONArray("tools").objects().forEach { tool ->
                        val card = ui.card(C.CARD, C.LINE, 16, 12)
                        val head = ui.row()
                        val state = tool.str("state")
                        val color = when { tool.has("available") && !tool.optBoolean("available") -> C.RED; state == "ready" -> C.GREEN; state == "loading" -> C.AMBER; else -> C.TX3 }
                        head.addView(ui.dot(color, 8).also { if (state == "loading") pulse(it) }, ui.lp(dp(8), dp(8), end = 8))
                        head.addView(ui.text(tool.str("label"), 14.5f, bold = true), ui.lp(0, WRAP, 1f))
                        val stateText = when {
                            tool.has("available") && !tool.optBoolean("available") -> "Indisponível"
                            state == "ready" -> "Carregado · ${tool.optInt("ramMb")} MB"
                            state == "loading" -> "Carregando…"
                            tool.str("id") == "voice" -> tool.str("model").ifBlank { "Pronto" }
                            else -> "Parado (sem uso de memória)"
                        }
                        head.addView(ui.text(stateText, 11.5f, C.TX3))
                        card.addView(head)
                        card.addView(ui.text(tool.str("description"), 12f, C.TX2), ui.lp(top = 4))
                        if (tool.str("id") == "tts") {
                            val tts = settings.optJSONObject("tts") ?: JSONObject()
                            card.addView(ui.text("Voz", 11.5f, C.TX3, bold = true), ui.lp(top = 10, bottom = 6))
                            card.addView(ui.flow(data.optJSONArray("voices").objects().map { v ->
                                ui.choice(v.str("label"), tts.str("voice") == v.str("id")) { save(obj("tts" to obj("voice" to v.str("id")))) }
                            }))
                            card.addView(ui.text("Velocidade", 11.5f, C.TX3, bold = true), ui.lp(top = 10, bottom = 6))
                            card.addView(ui.flow(listOf(0.9, 1.0, 1.1, 1.25, 1.4).map { sp ->
                                ui.choice("${sp}×".replace(".0×", "×"), kotlin.math.abs(tts.optDouble("speed", 1.1) - sp) < 0.01) { save(obj("tts" to obj("speed" to sp))) }
                            }))
                            card.addView(ui.action("▶  Ouvir amostra") { speak("Olá! Esta é a voz natural do Harness, gerada no seu servidor. Pronto, a atualização foi publicada.") }, ui.lp(MATCH, dp(40), top = 10))
                        }
                        if (tool.str("id") == "search") {
                            card.addView(ui.text("${tool.optInt("indexed")} conversas indexadas · ${tool.optInt("chunks")} trechos${if (tool.optBoolean("backfilling")) " · atualizando…" else ""}", 11.5f, C.TX2), ui.lp(top = 6))
                            card.addView(ui.action("Atualizar índice agora") {
                                request({ api.call("/api/local-tools/reindex", JSONObject()) }, scoped = false) { ui.toast("Indexando em segundo plano.") }
                            }, ui.lp(MATCH, dp(40), top = 8))
                        }
                        if (tool.str("id") == "assistant") {
                            card.addView(ui.text("Modelo", 11.5f, C.TX3, bold = true), ui.lp(top = 10, bottom = 6))
                            card.addView(ui.flow(data.optJSONArray("models").objects().map { m ->
                                ui.choice(m.str("label"), settings.str("assistantModel") == m.str("id")) { save(obj("assistantModel" to m.str("id"))) }
                            }))
                            if (tool.optInt("queued") > 0) card.addView(ui.text("${tool.optInt("queued")} tarefa(s) na fila", 11.5f, C.LAV), ui.lp(top = 6))
                            if (state != "idle") card.addView(ui.action("Liberar memória agora") {
                                request({ api.call("/api/local-tools/unload", JSONObject()) }, scoped = false) { ui.toast("Assistente descarregado."); load() }
                            }, ui.lp(MATCH, dp(40), top = 10))
                        }
                        content.addView(card, ui.lp(bottom = 10))
                    }

                    content.addView(ui.action("🧩  Skills dos agentes  ›") { dialog.dismiss(); skillsSheet() }, ui.lp(MATCH, dp(44), bottom = 8))
                    content.addView(ui.action("✦  Gerar imagem (experimental)") { dialog.dismiss(); generateImageSheet() }, ui.lp(MATCH, dp(44), bottom = 12))
                    content.addView(ui.caption("Atas de reunião"), ui.lp(top = 4, bottom = 6))
                    content.addView(ui.action("🎙  Gravar ata de reunião", primary = true) { dialog.dismiss(); minutesRecorder() }, ui.lp(MATCH, dp(46), bottom = 6))
                    val atas = ui.column(); content.addView(atas, ui.lp(bottom = 12)); minutesList(atas)
                    content.addView(ui.caption("Automações"), ui.lp(top = 4, bottom = 6))
                    fun toggle(key: String, title: String, note: String) {
                        val on = enabled.optBoolean(key, true)
                        menuOption(content, "${if (on) "●" else "○"}  $title", "${if (on) "Ligado" else "Desligado"} · $note") { save(obj("enabled" to obj(key to !on))) }
                    }
                    toggle("assistant", "Assistente local", "desligar para todas as tarefas abaixo")
                    toggle("summaries", "Resumos e etiquetas das conversas", "aparecem no seletor de conversas")
                    toggle("autoTitles", "Títulos automáticos", "só para conversas ainda sem nome")
                    toggle("voiceCleanup", "Limpar transcrição de voz", "pontua e tira “é, né…” depois do refinamento")
                    toggle("tts", "Voz natural", "usada no botão Ouvir")
                    toggle("search", "Busca por significado", "indexa as conversas em segundo plano")
                    toggle("mcp", "Disponível para Claude e Codex", "eles podem chamar as ferramentas locais")

                    val activity = data.optJSONArray("activity").objects()
                    if (activity.isNotEmpty()) {
                        content.addView(ui.caption("Uso recente"), ui.lp(top = 8, bottom = 6))
                        val box = ui.card(C.CARD, C.LINE, 14, 10)
                        activity.take(10).forEach { a ->
                            val ok = a.optBoolean("ok", true)
                            box.addView(ui.text("${if (ok) "✓" else "✕"}  ${a.str("task")} · ${duration(a.optLong("ms"))} · ${ago(a.optLong("at"))}", 11.5f, if (ok) C.TX2 else C.RED), ui.lp(bottom = 4))
                        }
                        content.addView(box)
                    }
                }
            }
            load()
        }
    }

    /** Detailed summary of a whole conversation: shown instantly when saved, updated in the background. */
    private fun summarySheet(id: String, title: String) {
        ui.sheet("Resumo da conversa") { body, dialog ->
            body.addView(ui.text(title, 14f, C.TX, bold = true), ui.lp(bottom = 4))
            val meta = ui.text("Consultando…", 12f, C.TX3)
            body.addView(meta, ui.lp(bottom = 8))
            val progress = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply { isIndeterminate = true; visibility = View.GONE }
            body.addView(progress, ui.lp(MATCH, WRAP, bottom = 6))
            val content = ui.column()
            body.addView(content)
            val action = ui.action("Gerar resumo completo", primary = true) {}
            body.addView(action, ui.lp(MATCH, dp(46), top = 12))
            val copy = ui.action("Copiar resumo") {}.apply { visibility = View.GONE }
            body.addView(copy, ui.lp(MATCH, dp(42), top = 8))
            var markdown = ""
            copy.setOnClickListener { copyText(markdown) }
            var loadRef: () -> Unit = {}
            fun poll(jobId: String) {
                progress.visibility = View.VISIBLE; action.isEnabled = false; action.text = "Gerando…"
                request({ api.call("/api/local-tools/summaries/jobs/${enc(jobId)}") }, onError = { progress.visibility = View.GONE; action.isEnabled = true; meta.text = it }, scoped = false) { job ->
                    if (!dialog.isShowing) return@request
                    when (job.str("status")) {
                        "running" -> { meta.text = job.str("progress").ifBlank { "Gerando…" } + "\nPode fechar: o resumo continua sendo feito e fica salvo."; clock.postDelayed({ if (dialog.isShowing) poll(jobId) }, 2000) }
                        "completed" -> { haptic(); loadRef() }
                        else -> { progress.visibility = View.GONE; action.isEnabled = true; action.text = "Tentar de novo"; meta.text = job.str("error").ifBlank { "Não deu certo." } }
                    }
                }
            }
            var forceNext = false
            fun start() {
                request({ api.call("/api/local-tools/summaries/${enc(id)}", obj("force" to forceNext)).optJSONObject("job") }, onError = { meta.text = it }, scoped = false) { job -> job?.str("id")?.let { poll(it) } }
            }
            action.setOnClickListener { start() }
            fun render(data: JSONObject) {
                val digest = data.optJSONObject("digest") ?: JSONObject()
                markdown = digest.str("markdown")
                content.removeAllViews(); progress.visibility = View.GONE; action.isEnabled = true
                if (markdown.isNotBlank()) {
                    md.render(markdown, content, 14f)
                    copy.visibility = View.VISIBLE
                    val fresh = digest.optInt("newTurns", 0)
                    meta.text = "Atualizado ${ago(digest.optLong("updatedAt"))} · ${digest.optInt("turnCount")} mensagens lidas" + if (fresh > 0) " · $fresh nova${if (fresh > 1) "s" else ""} desde então" else ""
                    action.text = if (fresh > 0) "Atualizar (lê só o que é novo)" else "Refazer o resumo"
                    forceNext = fresh == 0
                } else {
                    data.optJSONObject("summary")?.str("summary")?.takeIf { it.isNotBlank() }?.let { content.addView(ui.text(it, 13.5f, C.TX2)) }
                    meta.text = "O resumo completo lê a conversa inteira com o assistente local (grátis). Em conversas longas pode levar alguns minutos — você pode fechar e voltar depois."
                    action.text = "Gerar resumo completo"
                }
                digest.optJSONObject("job")?.takeIf { it.str("status") == "running" }?.let { poll(it.str("id")) }
            }
            fun load() { request({ api.call("/api/local-tools/summaries/${enc(id)}") }, onError = { meta.text = it }, scoped = false) { if (dialog.isShowing) render(it) } }
            loadRef = { load() }
            load()
        }
    }

    private fun logout() {
        HDialog(this).setTitle("Sair da conta?").setPositiveButton("Sair") { _, _ ->
            request({ runCatching { api.call("/api/auth/logout", JSONObject()) }; api.clear() }) { threadId = ""; saveThread(); login() }
        }.setNegativeButton("Cancelar", null).show()
    }

    // ───────────────────────── Tasks tab (execuções contínuas) ─────────────────────────

    private var taskList: LinearLayout? = null

    private fun tasksTab(refreshOnly: Boolean = false) {
        if (!refreshOnly) {
            val root = page()
            root.addView(header("Automação", "Execuções contínuas", ui.iconButton(R.drawable.ic_plus, "Nova execução") { newTaskSheet() }))
            taskList = ui.column().apply { setPadding(dp(14), 0, dp(14), dp(20)) }
            root.addView(ScrollView(this).apply { addView(taskList) }, ui.lp(MATCH, 0, 1f))
            taskList!!.addView(ui.text("Carregando…", 13.5f, C.TX3))
        }
        request({ api.call("/api/tasks").optJSONArray("tasks").objects() }, onError = { if (!refreshOnly) { taskList?.removeAllViews(); taskList?.addView(ui.text(it, 13.5f, C.RED)) } }) { tasks ->
            val failed = tasks.count { it.str("status") in setOf("failed", "blocked") }
            if (failed != failedTasks) { failedTasks = failed; drawTabs() }
            val list = taskList ?: return@request
            list.removeAllViews()
            val active = tasks.filter { it.str("status") in setOf("running", "queued", "waiting") }
            list.addView(ui.segmented(listOf("Todas ${tasks.size}", "Ativas ${active.size}", "Falhas $failed"), taskFilter) { taskFilter = it; tasksTab(refreshOnly = true) }, ui.lp(bottom = 12))
            val shown = when (taskFilter) { 1 -> active; 2 -> tasks.filter { it.str("status") in setOf("failed", "blocked") }; else -> tasks }
            if (shown.isEmpty()) list.addView(ui.text(if (tasks.isEmpty()) "Nenhuma execução contínua ainda. Toque em + para criar: o agente segue sozinho até o objetivo, trocando de conta quando o limite de uso chegar." else "Nada neste filtro.", 14f, C.TX3), ui.lp(top = 10))
            for (task in shown) list.addView(taskCard(task), ui.lp(bottom = 8))
        }
    }

    private fun taskStatus(status: String) = when (status) {
        "running" -> "info" to "Em andamento"; "queued" -> "info" to "Na fila"; "waiting" -> "warn" to "Aguardando janela"
        "completed" -> "ok" to "Concluída"; "failed" -> "bad" to "Falhou"; "blocked" -> "bad" to "Bloqueada"; "stopped" -> "" to "Parada"; else -> "" to status
    }

    private fun taskCard(task: JSONObject): View {
        val (kind, label) = taskStatus(task.str("status"))
        val failed = kind == "bad"
        val card = ui.card(C.CARD, if (failed) 0xff4a2626.toInt() else C.LINE, 16, 12)
        val top = ui.row()
        top.addView(ui.text(task.str("title"), 14f, bold = true).apply { maxLines = 1; ellipsize = android.text.TextUtils.TruncateAt.END }, ui.lp(0, WRAP, 1f, end = 8))
        top.addView(ui.statusPill(kind, label))
        card.addView(top)
        val meta = listOf("${task.optInt("segmentCount")} etapa(s)", task.str("currentAccountLabel"), projectFor(task.str("cwd")), ago(task.optLong("updatedAt"))).filter { it.isNotBlank() }.joinToString(" · ")
        card.addView(ui.text(meta, 11.5f, C.TX3), ui.lp(top = 5))
        val error = task.str("error").ifBlank { if (failed) task.str("lastOutcome") else "" }
        if (error.isNotBlank()) card.addView(ui.text(error.take(220), 11f, 0xffff9c9c.toInt(), mono = true).apply {
            background = ui.shape(0xff221213.toInt(), 10, 1, 0xff3d1d1e.toInt()); setPadding(dp(10), dp(8), dp(10), dp(8))
        }, ui.lp(top = 9))
        if (task.str("status") == "waiting" && task.optLong("nextAttemptAt") > 0) card.addView(ui.text("Próxima tentativa às ${clockTime(task.optLong("nextAttemptAt") / 1000.0)}", 11.5f, C.AMBER), ui.lp(top = 6))
        card.setOnClickListener { taskDetail(task.str("id")) }
        return card
    }

    private fun taskDetail(id: String) {
        request({ api.call("/api/tasks/${enc(id)}").getJSONObject("task") }) { task ->
            val (kind, label) = taskStatus(task.str("status"))
            ui.sheet(task.str("title")) { body, dialog ->
                val top = ui.row(); top.addView(ui.statusPill(kind, label)); top.addView(ui.text("  ${projectFor(task.str("cwd"))}", 12f, C.TX3)); body.addView(top, ui.lp(bottom = 10))
                body.addView(ui.caption("Objetivo"), ui.lp(bottom = 6))
                body.addView(ui.text(task.str("goal").take(1200), 13.5f, C.TX2).apply { setTextIsSelectable(true) }, ui.lp(bottom = 14))
                val segments = task.optJSONArray("segments").objects()
                if (segments.isNotEmpty()) {
                    body.addView(ui.caption("Etapas"), ui.lp(bottom = 8))
                    segments.takeLast(12).forEach { s ->
                        val ok = s.str("outcome") == "completed"
                        val line = ui.row().apply { gravity = Gravity.TOP }
                        line.addView(ui.text(if (ok) "✓" else if (s.str("outcome").isEmpty()) "●" else "!", 11f, if (ok) C.GREEN else if (s.str("outcome").isEmpty()) C.LAV else C.AMBER, bold = true).apply { gravity = Gravity.CENTER; background = ui.shape(0xff1d2128.toInt(), 12) }, ui.lp(dp(24), dp(24), end = 10))
                        val texts = ui.column()
                        texts.addView(ui.text(account(s.str("accountId"))?.str("label") ?: s.str("accountId").ifBlank { "Conta" }, 13f))
                        texts.addView(ui.text(listOf(s.str("outcome").ifBlank { "em andamento" }, s.str("summary").take(140)).filter { it.isNotBlank() }.joinToString(" · "), 11.5f, C.TX3))
                        line.addView(texts, ui.lp(0, WRAP, 1f))
                        body.addView(line, ui.lp(bottom = 10))
                    }
                }
                task.str("error").takeIf { it.isNotBlank() }?.let { body.addView(ui.text(it, 11.5f, 0xffff9c9c.toInt(), mono = true).apply { background = ui.shape(0xff221213.toInt(), 10); setPadding(dp(10), dp(8), dp(10), dp(8)) }, ui.lp(bottom = 12)) }
                val actions = ui.row()
                val status = task.str("status")
                if (status in setOf("running", "queued", "waiting")) actions.addView(ui.action("Parar") {
                    request({ api.call("/api/tasks/${enc(id)}/stop", JSONObject()) }) { dialog.dismiss(); tasksTab(refreshOnly = true) }
                }, ui.lp(0, dp(44), 1f, end = 8))
                else actions.addView(ui.action("Retomar", primary = true) {
                    request({ api.call("/api/tasks/${enc(id)}/resume", obj("note" to "")) }) { dialog.dismiss(); tasksTab(refreshOnly = true) }
                }, ui.lp(0, dp(44), 1f, end = 8))
                if (task.str("threadId").isNotBlank()) actions.addView(ui.action("Abrir conversa") { dialog.dismiss(); openThread(task.str("threadId"), task.str("title"), task.str("cwd")) }, ui.lp(0, dp(44), 1f))
                body.addView(actions, ui.lp(top = 6))
            }
        }
    }

    private fun newTaskSheet() {
        val open = {
            ui.sheet("Nova execução contínua") { body, dialog ->
                body.addView(ui.text("O agente trabalha sozinho até concluir o objetivo, trocando de conta quando o limite de uso chega.", 12.5f, C.TX3), ui.lp(bottom = 12))
                body.addView(ui.caption("Objetivo"), ui.lp(bottom = 6))
                val goal = ui.field("Ex.: Termine a migração do checkout, rode os testes e deixe pronto para revisão.", multi = true).apply { minLines = 4; gravity = Gravity.TOP }
                body.addView(goal)
                var cwd = threadCwd
                body.addView(ui.caption("Projeto"), ui.lp(top = 14, bottom = 8))
                val box = ui.column()
                fun draw() {
                    box.removeAllViews()
                    val chips = mutableListOf<View>(ui.choice("Sem projeto", cwd.isEmpty()) { cwd = ""; draw() })
                    projects.forEach { p -> chips += ui.choice(p.str("name").ifBlank { p.str("cwd").substringAfterLast('/') }, cwd == p.str("cwd")) { cwd = p.str("cwd"); draw() } }
                    box.addView(ui.flow(chips))
                }
                draw(); body.addView(box)
                body.addView(ui.action("Iniciar execução", primary = true) {
                    val text = goal.text.toString().trim()
                    if (text.isEmpty()) { ui.toast("Descreva o objetivo."); return@action }
                    val data = obj("goal" to text); if (cwd.isNotEmpty()) data.put("cwd", cwd)
                    request({ api.call("/api/tasks", data) }) { dialog.dismiss(); ui.toast("Execução criada."); tasksTab(refreshOnly = true) }
                }, ui.lp(MATCH, dp(48), top = 18))
            }
        }
        if (projects.isEmpty()) request({ api.call("/api/projects").optJSONArray("projects").objects() }) { projects = it; open() } else open()
    }

    // ───────────────────────── Overview tab ─────────────────────────

    private fun overviewTab() {
        val root = page()
        root.addView(header("Visão geral", "Uso e ambiente", ui.iconButton(R.drawable.ic_refresh, "Atualizar") { show(TAB_OVERVIEW) }, ui.iconButton(R.drawable.ic_more, "Menu") { appMenu() }))
        val list = ui.column().apply { setPadding(dp(14), 0, dp(14), dp(20)) }
        root.addView(ScrollView(this).apply { addView(list) }, ui.lp(MATCH, 0, 1f))
        val tools = ui.row()
        tools.addView(ui.action("Saúde da VPS  ›") { serverHealthSheet() }, ui.lp(0, dp(46), 1f, end = 8))
        tools.addView(ui.action("Terminal  ›") { terminalScreen() }, ui.lp(0, dp(46), 1f))
        root.addView(tools, 1, ui.lp(MATCH, WRAP, start = 14, end = 14, bottom = 8))
        root.addView(ui.action("✦  Ferramentas locais  ›") { localToolsSheet() }.apply { contentDescription = "Ferramentas locais: assistente, voz e automações" }, 2, ui.lp(MATCH, dp(46), start = 14, end = 14, bottom = 10))
        list.addView(ui.text("Carregando contas…", 13.5f, C.TX3))
        request({ api.call("/api/accounts") }, onError = { list.removeAllViews(); list.addView(ui.text(it, 13.5f, C.RED)) }) { data ->
            accounts = data.optJSONArray("accounts").objects(); rotation = data.optJSONObject("rotation") ?: JSONObject()
            list.removeAllViews()
            val enabled = accounts.filter { it.optBoolean("enabled") }
            val available = enabled.count { it.optBoolean("available") }
            val busy = accounts.count { it.str("busyWith").isNotBlank() }
            val kpis = ui.row()
            fun kpi(title: String, value: String, note: String, percent: Double?, color: Int) = ui.card(C.CARD, C.LINE, 16, 12).apply {
                addView(ui.caption(title)); addView(ui.text(value, 21f, bold = true), ui.lp(top = 4))
                addView(ui.progress(percent, color), ui.lp(MATCH, dp(5), top = 8)); addView(ui.text(note, 10.5f, C.TX3).apply { maxLines = 1 }, ui.lp(top = 6))
            }
            kpis.addView(kpi("Contas", "$available/${enabled.size}", "disponíveis", if (enabled.isEmpty()) 0.0 else available * 100.0 / enabled.size, C.GREEN), ui.lp(0, WRAP, 1f, end = 8))
            kpis.addView(kpi("Em uso", "$busy", if (busy == 0) "nenhuma execução" else "executando agora", if (enabled.isEmpty()) 0.0 else busy * 100.0 / enabled.size, C.LAV), ui.lp(0, WRAP, 1f, end = 8))
            kpis.addView(kpi("Troca", "${rotation.optInt("switchAtPercent", 90)}%", "limite de uso", rotation.optInt("switchAtPercent", 90).toDouble(), C.AMBER), ui.lp(0, WRAP, 1f))
            list.addView(kpis, ui.lp(bottom = 16))
            val head = ui.row()
            head.addView(ui.text("Contas e fila", 14.5f, bold = true), ui.lp(0, WRAP, 1f))
            head.addView(ui.text("use ↑↓ para reordenar", 11.5f, C.TX3))
            list.addView(head, ui.lp(bottom = 8))
            val order = rotation.optJSONArray("order").strings().ifEmpty { accounts.map { it.str("id") } }
            val ordered = order.mapNotNull { id -> accounts.firstOrNull { it.str("id") == id } } + accounts.filter { it.str("id") !in order }
            ordered.forEachIndexed { index, acc -> list.addView(accountCard(acc, index, ordered.map { it.str("id") }), ui.lp(bottom = 8)) }
            val rules = ui.card(C.CARD, C.LINE, 16, 0)
            fun ruleRow(title: String, note: String, value: Boolean, key: String) = ui.row().apply {
                setPadding(dp(14), dp(12), dp(12), dp(12))
                val t = ui.column(); t.addView(ui.text(title, 13.5f)); t.addView(ui.text(note, 11.5f, C.TX3)); addView(t, ui.lp(0, WRAP, 1f))
                addView(Switch(this@MainActivity).apply {
                    isChecked = value
                    setOnCheckedChangeListener { _, on -> request({ api.call("/api/accounts/rotation", obj(key to on)) }) { r -> this@MainActivity.rotation = r.optJSONObject("rotation") ?: this@MainActivity.rotation } }
                })
            }
            rules.addView(ruleRow("Continuar em outra conta", "Quando o limite chega, segue na próxima da fila", rotation.optBoolean("autoContinue", true), "autoContinue"))
            rules.addView(View(this).apply { setBackgroundColor(C.LINE) }, ui.lp(MATCH, 1, start = 12, end = 12))
            rules.addView(ruleRow("Troca antecipada", "Passa a vez antes de estourar o limite", rotation.optBoolean("proactiveHandoff", false), "proactiveHandoff"))
            list.addView(ui.text("Regras de troca", 14.5f, bold = true), ui.lp(top = 8, bottom = 8))
            list.addView(rules)
            val providers = data.optJSONArray("providers").objects()
            list.addView(ui.action("+ Conectar nova conta") { connectAccountSheet(providers) }.apply { background = ui.shape(Color.TRANSPARENT, 14, 1, C.LINE2) }, ui.lp(MATCH, dp(46), top = 14))
            list.addView(notificationsCard(), ui.lp(top = 14))
            list.addView(ui.text("Codex Harness ${versionName()} · Android", 11.5f, C.TX3).apply { gravity = Gravity.CENTER }, ui.lp(top = 16))
        }
    }

    private fun bytesLabel(bytes: Double): String {
        if (!bytes.isFinite() || bytes < 0) return "—"
        var n = bytes; var i = 0
        val units = arrayOf("B", "KiB", "MiB", "GiB", "TiB")
        while (n >= 1024 && i < units.lastIndex) { n /= 1024; i++ }
        return if (i == 0) "${n.toLong()} B" else "${String.format(Locale("pt", "BR"), "%.1f", n)} ${units[i]}"
    }

    private fun serverHealthSheet() {
        ui.sheet("Saúde da VPS") { body, dialog ->
            val controls = ui.row()
            val updated = ui.text("Lendo métricas…", 11.5f, C.TX3)
            controls.addView(updated, ui.lp(0, WRAP, 1f))
            val refresh = ui.action("Atualizar") {}
            controls.addView(refresh, ui.lp(WRAP, dp(40)))
            body.addView(controls, ui.lp(bottom = 10))
            val content = ui.column(); body.addView(content)
            var loading = false
            lateinit var load: (Boolean) -> Unit
            val pollHealth = object : Runnable {
                override fun run() {
                    if (!dialog.isShowing) return
                    load(false)
                    clock.postDelayed(this, 60_000)
                }
            }
            fun render(data: JSONObject) {
                content.removeAllViews()
                val host = data.optJSONObject("host")
                val docker = data.optJSONObject("docker")
                if (host == null) { content.addView(ui.text("Métricas do servidor indisponíveis.", 13f, C.RED)); return }
                val cpu = host.optJSONObject("cpu") ?: JSONObject()
                val memory = host.optJSONObject("memory") ?: JSONObject()
                val disk = host.optJSONObject("disk")
                fun metric(name: String, value: String, detail: String, percent: Double?) {
                    val card = ui.card(C.CARD, C.LINE, 14, 11)
                    val head = ui.row(); head.addView(ui.text(name, 13f, C.TX2), ui.lp(0, WRAP, 1f)); head.addView(ui.text(value, 13f, C.TX, bold = true)); card.addView(head)
                    if (percent != null && percent.isFinite()) card.addView(ui.progress(percent, if (percent >= 90) C.RED else if (percent >= 75) C.AMBER else C.LAV), ui.lp(MATCH, dp(5), top = 8))
                    card.addView(ui.text(detail, 11.5f, C.TX3), ui.lp(top = 6)); content.addView(card, ui.lp(bottom = 7))
                }
                val cpuPct = cpu.optDouble("percent", Double.NaN)
                metric("CPU", if (cpuPct.isFinite()) "${String.format(Locale("pt", "BR"), "%.1f", cpuPct)}%" else "—", "${cpu.optInt("cores")} vCPU · amostra de uso", cpuPct)
                val total = memory.optDouble("totalBytes", 0.0); val used = memory.optDouble("usedBytes", 0.0)
                metric("Memória", "${bytesLabel(memory.optDouble("availableBytes", Double.NaN))} disponíveis", "${bytesLabel(used)} usados de ${bytesLabel(total)}", if (total > 0) 100.0 * used / total else null)
                if (disk != null) metric("Disco raiz", "${bytesLabel(disk.optDouble("availableBytes", Double.NaN))} livres", "${bytesLabel(disk.optDouble("usedBytes", Double.NaN))} usados de ${bytesLabel(disk.optDouble("totalBytes", Double.NaN))}", disk.optDouble("usedPercent", Double.NaN))
                content.addView(ui.text("Projetos e serviços", 15f, C.TX, bold = true), ui.lp(top = 12, bottom = 8))
                host.optJSONArray("services").objects().forEach { service ->
                    val card = ui.card(C.CARD, C.LINE, 14, 11)
                    card.addView(ui.text(service.str("name"), 13.5f, C.TX, bold = true))
                    card.addView(ui.text("${service.str("status")} · CPU ${String.format(Locale("pt", "BR"), "%.1f", service.optDouble("cpuPercent", 0.0))}% · RAM ${bytesLabel(service.optDouble("memoryBytes", Double.NaN))}", 11.5f, C.TX3), ui.lp(top = 4)); content.addView(card, ui.lp(bottom = 7))
                }
                if (docker?.optBoolean("available") != true) content.addView(ui.text(docker?.str("error")?.ifBlank { null } ?: "Docker indisponível.", 13f, C.RED))
                else {
                    content.addView(ui.text("${docker.optInt("runningCount")} containers ativos · ${docker.optInt("stoppedCount")} parados", 12f, C.TX2), ui.lp(bottom = 8))
                    val containers = docker.optJSONArray("containers").objects()
                    val volumes = data.optJSONArray("dockerVolumes").objects()
                    docker.optJSONArray("projects").objects().forEach { project ->
                        val name = project.str("name"); val card = ui.card(C.CARD, C.LINE, 14, 11)
                        val state = if (project.optBoolean("unhealthy")) "Com falha" else if (project.optInt("stopped") > 0) "${project.optInt("running")}/${project.optInt("containers")} ativos" else "Em execução"
                        card.addView(ui.text(name, 14f, C.TX, bold = true))
                        card.addView(ui.text("${project.optInt("containers")} containers · $state · CPU ${String.format(Locale("pt", "BR"), "%.1f", project.optDouble("cpuPercent", 0.0))}%", 11.5f, C.TX2), ui.lp(top = 4))
                        card.addView(ui.text("RAM ${bytesLabel(project.optDouble("memoryBytes", Double.NaN))} · disco ${bytesLabel(project.optDouble("storageBytes", Double.NaN))}  ▾", 11.5f, C.TX3), ui.lp(top = 4))
                        val details = ui.column().apply { visibility = View.GONE }
                        containers.filter { it.str("project") == name }.forEach { c ->
                            val stateText = if (c.optBoolean("running")) "CPU ${String.format(Locale("pt", "BR"), "%.1f", c.optDouble("cpuPercent", 0.0))}% · RAM ${bytesLabel(c.optDouble("memoryBytes", Double.NaN))}" else c.str("status")
                            details.addView(ui.text("${c.str("name")} · $stateText · disco ${bytesLabel(c.optDouble("storageBytes", Double.NaN))}", 11.5f, C.TX2), ui.lp(top = 7))
                        }
                        if (project.str("sourcePath").isNotBlank()) details.addView(ui.text("Código: ${project.str("sourcePath")} · ${bytesLabel(project.optDouble("sourceBytes", Double.NaN))}", 11.5f, C.TX3), ui.lp(top = 7))
                        volumes.filter { it.str("project") == name }.forEach { v -> details.addView(ui.text("Volume: ${v.str("name")} · ${v.str("size")}", 11.5f, C.TX3), ui.lp(top = 6)) }
                        card.addView(details); card.setOnClickListener { details.visibility = if (details.visibility == View.VISIBLE) View.GONE else View.VISIBLE }
                        content.addView(card, ui.lp(bottom = 7))
                    }
                }
                content.addView(ui.text("Armazenamento Docker", 15f, C.TX, bold = true), ui.lp(top = 12, bottom = 8))
                val names = mapOf("Images" to "Imagens", "Containers" to "Containers", "Local Volumes" to "Volumes", "Build Cache" to "Cache de build")
                val storage = data.optJSONArray("dockerStorage").objects()
                if (storage.isEmpty()) content.addView(ui.text("Resumo indisponível.", 12f, C.TX3))
                storage.forEach { item ->
                    val reclaimable = item.str("reclaimable").takeIf { it.isNotBlank() }?.let { " · $it reclamável" }.orEmpty()
                    content.addView(ui.text("${names[item.str("type")] ?: item.str("type")}: ${item.str("size")}$reclaimable", 12.5f, C.TX2), ui.lp(bottom = 5))
                }
                val allVolumes = data.optJSONArray("dockerVolumes").objects()
                val locations = data.optJSONArray("storageLocations").objects()
                val directories = data.optJSONArray("projectDirectories").objects()
                val storageDetails = ui.column().apply { visibility = View.GONE }
                if (allVolumes.isNotEmpty()) {
                    storageDetails.addView(ui.text("Volumes", 12.5f, C.TX, bold = true), ui.lp(top = 8, bottom = 4))
                    allVolumes.forEach { v -> storageDetails.addView(ui.text("${v.str("name")} · ${v.str("size")} · ${v.str("project").ifBlank { "sem projeto atribuído" }}", 11.5f, C.TX2), ui.lp(bottom = 5)) }
                }
                if (locations.isNotEmpty() || directories.isNotEmpty()) {
                    storageDetails.addView(ui.text("Pastas principais", 12.5f, C.TX, bold = true), ui.lp(top = 8, bottom = 4))
                    locations.forEach { location -> storageDetails.addView(ui.text("${location.str("name")} · ${location.str("path")} · ${bytesLabel(location.optDouble("bytes", Double.NaN))}", 11.5f, C.TX2), ui.lp(bottom = 5)) }
                    directories.forEach { location -> storageDetails.addView(ui.text("Código · ${location.str("project")} · ${location.str("path")} · ${bytesLabel(location.optDouble("bytes", Double.NaN))}", 11.5f, C.TX2), ui.lp(bottom = 5)) }
                }
                content.addView(ui.action("Volumes e pastas  ▾") { storageDetails.visibility = if (storageDetails.visibility == View.VISIBLE) View.GONE else View.VISIBLE }, ui.lp(MATCH, dp(42), top = 8))
                content.addView(storageDetails)
                content.addView(ui.text("CPU é uma amostra. Limites configurados não são recursos reservados. Os totais de pastas e volumes podem se sobrepor.", 11f, C.TX3), ui.lp(top = 10))
                val checked = runCatching { java.time.Instant.parse(data.str("checkedAt")).epochSecond.toDouble() }.getOrNull()
                updated.text = if (checked != null) "Atualizado ${clockTime(checked)} · São Paulo" else "Leitura atualizada"
            }
            load = { force ->
                if (!loading) {
                    loading = true; refresh.isEnabled = false
                    request({ api.call("/api/server-health" + if (force) "?refresh=true" else "") }, onError = { loading = false; refresh.isEnabled = true; updated.text = "Atualização indisponível"; if (dialog.isShowing) ui.toast(it) }, scoped = false) { data ->
                        loading = false; refresh.isEnabled = true
                        if (dialog.isShowing) render(data)
                    }
                }
            }
            refresh.setOnClickListener { load(true) }
            dialog.setOnDismissListener { clock.removeCallbacks(pollHealth) }
            clock.post { if (dialog.isShowing) { load(false); clock.postDelayed(pollHealth, 60_000) } }
        }
    }

    private fun accountCard(acc: JSONObject, index: Int, order: List<String>): View {
        val id = acc.str("id")
        val inUse = acc.str("busyWith").isNotBlank()
        val card = ui.card(if (inUse) 0xff1c1a1a.toInt() else C.CARD, if (inUse) 0xff4a3427.toInt() else C.LINE, 16, 12)
        val head = ui.row()
        val color = providerColor(acc.str("provider"))
        head.addView(ui.text("${index + 1}", 12f, color, bold = true).apply { gravity = Gravity.CENTER; background = ui.shape((color and 0x00ffffff) or 0x33000000, 8) }, ui.lp(dp(26), dp(26), end = 10))
        val names = ui.column()
        val title = ui.row(); title.addView(ui.text(acc.str("label"), 14f, bold = true))
        if (inUse) title.addView(ui.statusPill("warn", "EM USO"), ui.lp(WRAP, WRAP, start = 6))
        if (id == accountId) title.addView(ui.statusPill("info", "NO CHAT"), ui.lp(WRAP, WRAP, start = 6))
        names.addView(title)
        names.addView(ui.text(listOf(acc.str("providerLabel"), acc.str("model"), effortName(acc.str("effort"))).filter { it.isNotBlank() }.joinToString(" · "), 11f, C.TX3).apply { maxLines = 1 })
        head.addView(names, ui.lp(0, WRAP, 1f))
        head.addView(ui.text("↑", 16f, if (index > 0) C.TX2 else C.LINE2).apply { setPadding(dp(8), dp(2), dp(8), dp(2)); if (index > 0) setOnClickListener { reorder(order, index, -1) }; contentDescription = "Subir na fila" })
        head.addView(ui.text("↓", 16f, if (index < order.lastIndex) C.TX2 else C.LINE2).apply { setPadding(dp(8), dp(2), dp(4), dp(2)); if (index < order.lastIndex) setOnClickListener { reorder(order, index, 1) }; contentDescription = "Descer na fila" })
        card.addView(head)
        val percent = if (acc.isNull("percent")) null else acc.optDouble("percent")
        val windows = usageWindowsView(acc)
        if (windows != null) card.addView(windows, ui.lp(top = 10))
        else if (percent != null) card.addView(ui.progress(percent, if (percent >= rotation.optInt("switchAtPercent", 90)) C.AMBER else C.LAV), ui.lp(MATCH, dp(5), top = 10))
        val status = ui.row()
        val ok = acc.optBoolean("available")
        status.addView(ui.dot(if (!acc.optBoolean("enabled")) C.TX3 else if (ok) C.GREEN else C.RED, 7))
        status.addView(ui.text(if (!acc.optBoolean("enabled")) "Desativada" else if (ok) "Disponível" else acc.str("unavailableReason").ifBlank { "Indisponível" }, 11.5f, C.TX2), ui.lp(0, WRAP, 1f, start = 6))
        status.addView(ui.text(if (windows != null) "" else if (percent != null) "${percent.toInt()}% usado" else "uso não informado", 11f, C.TX3))
        card.addView(status, ui.lp(top = 8))
        card.setOnClickListener { accountSheet(acc) }
        return card
    }

    private val usageNames = mapOf("five_hour" to "5 horas", "seven_day" to "Semana", "seven_day_opus" to "Semana · Opus", "seven_day_sonnet" to "Semana · Sonnet", "one_day" to "Dia", "thirty_day" to "30 dias")
    private fun usageName(key: String): String {
        val scope = key.substringBefore(':', "")
        val base = key.substringAfter(':')
        val name = usageNames[base] ?: Regex("^(\\d+)_min$").find(base)?.let { m -> val min = m.groupValues[1].toInt(); if (min % 60 == 0) "${min / 60} h" else "$min min" } ?: base.replace('_', ' ')
        return if (scope.isNotEmpty()) "$name · $scope" else name
    }
    private fun compactNumber(n: Long) = when { n >= 1_000_000 -> "%.1f mi".format(n / 1_000_000.0); n >= 1_000 -> "${n / 1000} mil"; else -> "$n" }

    /** "renova às 18:14 · em 2 h 05 min" or "renova sáb 21:58", always in São Paulo time. */
    private fun resetLabel(seconds: Long): String {
        if (seconds <= 0) return ""
        val ms = seconds * 1000
        val left = ms - System.currentTimeMillis()
        if (left <= 0) return "renovando"
        val zone = TimeZone.getTimeZone("America/Sao_Paulo")
        val time = SimpleDateFormat("HH:mm", Locale("pt", "BR")).apply { timeZone = zone }.format(Date(ms))
        return if (left < 24 * 3600_000L) "renova às $time · em ${duration(left).replace(Regex(" \\d+ s$"), "")}"
        else "renova ${SimpleDateFormat("EEE", Locale("pt", "BR")).apply { timeZone = zone }.format(Date(ms)).trimEnd('.')} $time"
    }

    /** One row per usage window (Codex 5 h + semana, Claude 5 h + semana…), same look for every provider. */
    private fun usageWindowsView(acc: JSONObject, detailed: Boolean = false): View? {
        val windows = acc.optJSONArray("usageWindows").objects().filter { it.has("percent") && !it.isNull("percent") }
        if (windows.isEmpty()) return null
        val order = listOf("five_hour", "one_day", "seven_day", "seven_day_opus", "seven_day_sonnet", "thirty_day")
        val box = ui.column()
        windows.sortedBy { order.indexOf(it.str("window").substringAfter(':')).let { i -> if (i < 0) 99 else i } }.forEachIndexed { index, w ->
            val percent = w.optDouble("percent")
            val color = when { percent >= rotation.optInt("switchAtPercent", 90) -> C.AMBER; percent >= 100 -> C.RED; else -> C.LAV }
            val line = ui.row()
            line.addView(ui.text(usageName(w.str("window")), if (detailed) 12.5f else 11.5f, C.TX2), ui.lp(0, WRAP, 1f))
            line.addView(ui.text("${if (percent % 1.0 == 0.0) percent.toInt().toString() else "%.1f".format(percent)}%", if (detailed) 13f else 12f, if (percent >= rotation.optInt("switchAtPercent", 90)) C.AMBER else C.TX, bold = true))
            box.addView(line, ui.lp(top = if (index > 0) 8 else 0))
            box.addView(ui.progress(percent, color), ui.lp(MATCH, dp(5), top = 4))
            val reset = resetLabel(w.optLong("resetsAt"))
            val note = if (w.optBoolean("renewed")) "renovou · aguardando nova leitura${if (reset.isNotEmpty()) " · próxima $reset".replace("renova ", "") else ""}" else reset
            if (note.isNotEmpty()) box.addView(ui.text(note, 10.5f, C.TX3), ui.lp(top = 3))
        }
        return box
    }

    private fun reorder(order: List<String>, index: Int, delta: Int) {
        val list = order.toMutableList()
        Collections.swap(list, index, index + delta)
        request({ api.call("/api/accounts/rotation", obj("order" to JSONArray(list))) }) { show(TAB_OVERVIEW) }
    }

    private fun accountSheet(acc: JSONObject) = ui.sheet(acc.str("label")) { body, dialog ->
        body.addView(ui.text(listOf(acc.str("providerLabel"), acc.str("model"), effortName(acc.str("effort"))).filter { it.isNotBlank() }.joinToString(" · "), 12.5f, C.TX3), ui.lp(bottom = 12))
        val kpis = ui.row()
        fun small(title: String, value: String) = ui.card(C.CARD, C.LINE, 14, 10).apply { addView(ui.caption(title)); addView(ui.text(value, 17f, bold = true), ui.lp(top = 3)) }
        kpis.addView(small("Etapas", "${acc.optInt("segments")}"), ui.lp(0, WRAP, 1f, end = 6))
        kpis.addView(small("Uso", if (acc.isNull("percent")) "n/d" else "${acc.optDouble("percent").toInt()}%"), ui.lp(0, WRAP, 1f, end = 6))
        kpis.addView(small("Último uso", if (acc.optLong("lastUsedAt") > 0) ago(acc.optLong("lastUsedAt")) else "—"), ui.lp(0, WRAP, 1f))
        body.addView(kpis, ui.lp(bottom = 12))
        usageWindowsView(acc, detailed = true)?.let { body.addView(it, ui.lp(bottom = 10)) }
        acc.optJSONObject("reportedUsage")?.takeIf { it.optLong("totalTokens") > 0 }?.let { u ->
            body.addView(ui.text("Tokens registrados pelo harness: ${compactNumber(u.optLong("totalTokens"))} (entrada ${compactNumber(u.optLong("inputTokens"))} · saída ${compactNumber(u.optLong("outputTokens"))}) em ${u.optInt("runs")} execuç${if (u.optInt("runs") == 1) "ão" else "ões"}", 11.5f, C.TX3), ui.lp(bottom = 10))
        }
        if (acc.str("provider") == "claude-code") {
            body.addView(ui.caption("Acesso do agente"), ui.lp(top = 6, bottom = 8))
            val mode = acc.str("permissionMode")
            fun option(title: String, note: String, value: String) = ui.card(if (mode == value) C.SELECT else C.CARD, if (mode == value) C.SELECT_LINE else C.LINE, 15, 12).apply {
                addView(ui.text(title, 13.5f, bold = true)); addView(ui.text(note, 11.5f, C.TX3), ui.lp(top = 2))
                setOnClickListener {
                    if (mode == value) return@setOnClickListener
                    request({ api.call("/api/accounts/${enc(acc.str("id"))}/access", obj("mode" to value)) }) { dialog.dismiss(); show(TAB_OVERVIEW); ui.toast("Acesso atualizado.") }
                }
            }
            body.addView(option("Acesso completo", "Libera as ferramentas que a CLI oferece, sem pedir aprovação", "bypassPermissions"), ui.lp(bottom = 8))
            body.addView(option("Editar com autorização", "Edita arquivos; comandos sensíveis pedem aprovação (bloqueados em headless)", "acceptEdits"), ui.lp(bottom = 8))
            body.addView(ui.text("Vale para a conta inteira. Em execução sem tela, pedidos de aprovação são bloqueados e registrados nos erros da conversa.", 11.5f, C.TX3), ui.lp(bottom = 8))
        }
        val actions = ui.row()
        body.addView(ui.action(if (acc.optBoolean("loggedIn")) "Reconectar conta  ›" else "Conectar conta  ›") { dialog.dismiss(); openConnect(acc.str("id")) }, ui.lp(MATCH, dp(44), top = 4, bottom = 4))
        actions.addView(ui.action("Verificar status") { request({ api.call("/api/accounts/${enc(acc.str("id"))}/check", JSONObject()) }) { dialog.dismiss(); show(TAB_OVERVIEW) } }, ui.lp(0, dp(44), 1f, end = 8))
        actions.addView(ui.action("Usar no chat", primary = true) { accountId = acc.str("id"); model = ""; effort = ""; saveSelection(); dialog.dismiss(); ui.toast("${acc.str("label")} responde as próximas mensagens.") }, ui.lp(0, dp(44), 1f))
        body.addView(actions, ui.lp(top = 8))
    }

    private fun versionName(): String = runCatching { packageManager.getPackageInfo(packageName, 0).versionName ?: "" }.getOrDefault("")

    private fun appMenu() {
        val bioLabel = if (api.biometricEnabled()) "Desativar biometria" else "Ativar biometria"
        HDialog(this).setTitle("Codex Harness ${versionName()}").setItems(arrayOf("Verificar atualizações", bioLabel, "Abrir Web Harness", "Sair da conta")) { _, i ->
            when (i) {
                0 -> checkUpdate(manual = true)
                1 -> if (api.biometricEnabled()) {
                    HDialog(this).setTitle("Desativar biometria?").setMessage("O app voltará a abrir com a sessão salva sem pedir biometria.")
                        .setPositiveButton("Desativar") { _, _ -> runCatching { api.disableBiometric() }.onSuccess { ui.toast("Biometria desativada.") }.onFailure { ui.toast("Não consegui alterar: ${it.message}") } }
                        .setNegativeButton("Cancelar", null).show()
                } else HDialog(this).setTitle("Ativar biometria?")
                    .setMessage("A biometria protege a sessão salva neste aparelho. Será solicitada quando o processo do app for reiniciado. Após reiniciar o celular, notificações ficam pausadas até desbloquear o app.")
                    .setPositiveButton("Ativar") { _, _ -> enableBiometric() }.setNegativeButton("Cancelar", null).show()
                2 -> openLink("$BASE/")
                3 -> logout()
            }
        }.show()
    }

    // ───────────────────────── Notifications ─────────────────────────

    private fun notificationsCard(): View {
        val card = ui.card(C.CARD, C.LINE, 16, 0)
        val line = ui.row().apply { setPadding(dp(14), dp(12), dp(12), dp(12)) }
        val texts = ui.column()
        texts.addView(ui.text("Notificações", 13.5f))
        texts.addView(ui.text("Avisa quando uma resposta termina, uma aprovação espera você ou uma execução contínua acaba. Mantém uma conexão leve com o servidor e um aviso discreto fixo.", 11.5f, C.TX3))
        line.addView(texts, ui.lp(0, WRAP, 1f, end = 8))
        line.addView(Switch(this).apply {
            isChecked = NotifyService.enabled(this@MainActivity)
            setOnCheckedChangeListener { _, on -> setNotifications(on) }
        })
        card.addView(line)
        return card
    }

    private fun setNotifications(on: Boolean) {
        prefs.edit().putBoolean("notifications", on).apply()
        if (!on) { NotifyService.stop(this); ui.toast("Notificações desligadas."); return }
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), ASK_NOTIFY); return
        }
        runCatching { NotifyService.start(this) }.onSuccess { ui.toast("Notificações ligadas.") }.onFailure { ui.toast("Não consegui ligar: ${it.message}") }
    }

    // ───────────────────────── Server terminal ─────────────────────────

    /** The Web Harness shell (30 min sessions on the VPS), with a key row for what the phone keyboard lacks. */
    private fun terminalScreen() = fullscreen { frame, dialog ->
        var sessionId = ""
        var seq = -1
        var polling = true
        val column = ui.column()
        val head = ui.row().apply { setPadding(dp(16), dp(12), dp(56), dp(8)) }
        val titles = ui.column()
        titles.addView(ui.text("Terminal do servidor", 15f, bold = true))
        val status = ui.text("Conectando…", 11.5f, C.TX3)
        titles.addView(status)
        head.addView(titles, ui.lp(0, WRAP, 1f))
        lateinit var startButton: TextView
        column.addView(head)
        val output = ui.text("", 12f, 0xffd5dae5.toInt(), mono = true).apply { setTextIsSelectable(true); setPadding(dp(12), dp(8), dp(12), dp(12)) }
        val outScroll = ScrollView(this).apply { setBackgroundColor(0xff07080a.toInt()); addView(output) }
        column.addView(outScroll, ui.lp(MATCH, 0, 1f))
        fun send(data: String) {
            if (sessionId.isEmpty()) return
            val id = sessionId
            worker.execute { runCatching { api.call("/api/server-terminal/${enc(id)}/input", obj("data" to data)) }.onFailure { runOnUiThread { ui.toast(it.message ?: "Falha ao enviar.") } } }
        }
        val keys = ui.row().apply { setPadding(dp(8), dp(6), dp(8), dp(4)) }
        listOf("Ctrl+C" to "\u0003", "Tab" to "\t", "Esc" to "\u001b", "↑" to "\u001b[A", "↓" to "\u001b[B", "←" to "\u001b[D", "→" to "\u001b[C", "Ctrl+D" to "\u0004", "Ctrl+L" to "\u000c", "Ctrl+Z" to "\u001a", "|" to "|", "~" to "~", "/" to "/", "-" to "-").forEach { (label, data) ->
            keys.addView(ui.text(label, 12.5f, C.TX).apply { background = ui.shape(C.CARD2, 9, 1, C.LINE2); setPadding(dp(11), dp(8), dp(11), dp(8)); setOnClickListener { send(data) } }, ui.lp(WRAP, WRAP, end = 6))
        }
        column.addView(HorizontalScrollView(this).apply { isHorizontalScrollBarEnabled = false; addView(keys) })
        val inputRow = ui.row().apply { setPadding(dp(8), dp(4), dp(8), dp(10)) }
        val input = ui.field("Comando…").apply {
            typeface = android.graphics.Typeface.MONOSPACE
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
            imeOptions = EditorInfo.IME_ACTION_SEND
        }
        fun submitLine() { val line = input.text.toString(); input.text.clear(); send(line + "\r") }
        input.setOnEditorActionListener { _, _, _ -> submitLine(); true }
        inputRow.addView(input, ui.lp(0, WRAP, 1f, end = 8))
        inputRow.addView(ui.action("Enviar", primary = true) { submitLine() }, ui.lp(WRAP, dp(44)))
        column.addView(inputRow)
        frame.addView(column, FrameLayout.LayoutParams(MATCH, MATCH))

        fun render(session: JSONObject?) {
            val running = session?.str("status") == "running"
            sessionId = if (running) session!!.str("id") else sessionId
            status.text = when {
                session == null -> "Sem sessão aberta"
                running -> "Ativa · ${session.str("cwd")} · encerra sozinha após 30 min"
                else -> "Encerrada" + session.str("detail").takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty()
            }
            startButton.text = if (running) "Encerrar" else "Nova sessão"
            if (session != null && session.optInt("outputSeq") != seq) {
                seq = session.optInt("outputSeq")
                val nearEnd = output.height - (outScroll.scrollY + outScroll.height) < dp(80)
                output.text = cleanTerminal(session.str("output").takeLast(60_000))
                if (nearEnd || seq <= 1) outScroll.post { outScroll.fullScroll(View.FOCUS_DOWN) }
            }
        }
        fun start() {
            val charWidth = android.graphics.Paint().apply { typeface = android.graphics.Typeface.MONOSPACE; textSize = 12f * resources.displayMetrics.scaledDensity }.measureText("M")
            val cols = ((resources.displayMetrics.widthPixels - dp(24)) / charWidth).toInt().coerceIn(40, 160)
            status.text = "Abrindo sessão…"
            worker.execute {
                val r = runCatching { api.call("/api/server-terminal", obj("cols" to cols, "rows" to 30)).optJSONObject("session") }
                runOnUiThread { r.onSuccess { seq = -1; render(it) }.onFailure { status.text = it.message ?: "Falha ao abrir." } }
            }
        }
        startButton = ui.action("Nova sessão") {
            if (startButton.text == "Encerrar" && sessionId.isNotEmpty()) {
                val id = sessionId
                worker.execute { val r = runCatching { api.call("/api/server-terminal/${enc(id)}", method = "DELETE").optJSONObject("session") }; runOnUiThread { r.onSuccess { render(it) } } }
            } else start()
        }
        head.addView(startButton, ui.lp(WRAP, dp(38)))
        val loop = object : Runnable {
            override fun run() {
                if (!polling) return
                worker.execute {
                    val r = runCatching { if (sessionId.isEmpty()) api.call("/api/server-terminal").optJSONObject("session") else api.call("/api/server-terminal/${enc(sessionId)}").optJSONObject("session") }
                    runOnUiThread { if (polling) { r.onSuccess { render(it) }; clock.postDelayed(this, if (sessionId.isEmpty()) 2500 else 700) } }
                }
            }
        }
        dialog.setOnDismissListener { polling = false }
        worker.execute {
            val r = runCatching { api.call("/api/server-terminal").optJSONObject("session") }
            runOnUiThread {
                r.onSuccess { existing -> if (existing?.str("status") == "running") render(existing) else start() }.onFailure { status.text = it.message ?: "Falha ao conectar." }
                clock.postDelayed(loop, 700)
            }
        }
    }

    // ───────────────────────── Connect accounts ─────────────────────────

    private fun connectAccountSheet(providers: List<JSONObject>) = ui.sheet("Conectar nova conta") { body, dialog ->
        body.addView(ui.text("Escolha o provedor. O login roda num terminal na VPS; o app mostra os links e códigos para você concluir pelo celular.", 12.5f, C.TX3), ui.lp(bottom = 12))
        val names = mapOf("codex" to "Codex", "claude-code" to "Claude", "antigravity" to "Antigravity", "gemini-cli" to "Gemini")
        val bases = mapOf("codex" to "codex", "claude-code" to "claude", "antigravity" to "google", "gemini-cli" to "gemini")
        providers.forEach { provider ->
            val pid = provider.str("id")
            menuOption(body, names[pid] ?: provider.str("label"), provider.str("label")) {
                val base = bases[pid] ?: pid
                val id = (1..99).map { "$base-$it" }.firstOrNull { candidate -> accounts.none { it.str("id") == candidate } } ?: "$base-${System.currentTimeMillis() % 1000}"
                val label = "${names[pid] ?: provider.str("label")} ${id.substringAfterLast('-')}"
                request({ api.call("/api/accounts", obj("provider" to pid, "id" to id, "label" to label)) }) { data ->
                    accounts = data.optJSONArray("accounts").objects()
                    dialog.dismiss()
                    openConnect(data.optJSONObject("account")?.str("id") ?: id)
                }
            }
        }
    }

    /** Same flow as the web wizard: CLI check/install, choose a login flow, follow links/codes, type into the login terminal. */
    private fun openConnect(accountId: String) = request({ api.call("/api/accounts/${enc(accountId)}/setup") }) { data ->
        val setup = data.optJSONObject("setup") ?: JSONObject()
        val label = account(accountId)?.str("label") ?: setup.str("providerLabel")
        fullscreen { frame, dialog ->
            var sessionId = ""
            var polling = true
            var flowId = setup.optJSONArray("flows").objects().firstOrNull()?.str("id").orEmpty()
            val list = ui.column().apply { setPadding(dp(16), dp(14), dp(16), dp(30)) }
            frame.addView(ScrollView(this).apply { addView(list) }, FrameLayout.LayoutParams(MATCH, MATCH))
            list.addView(ui.text("Conectar · $label", 17f, bold = true).apply { setPadding(0, 0, dp(44), 0) })
            val installed = setup.str("binPath").isNotBlank()
            val cli = ui.row()
            cli.addView(ui.statusPill(if (installed) "ok" else "warn", if (installed) "CLI instalada" else "CLI não encontrada"))
            if (data.optBoolean("loggedIn")) cli.addView(ui.statusPill("ok", "Conectada"), ui.lp(WRAP, WRAP, start = 6))
            list.addView(cli, ui.lp(top = 10))
            list.addView(ui.text(listOf(setup.str("binPath").ifBlank { setup.str("bin") }, setup.str("version")).filter { it.isNotBlank() }.joinToString(" · "), 11.5f, C.TX3, mono = true), ui.lp(top = 4))
            setup.str("notes").takeIf { it.isNotBlank() }?.let { list.addView(ui.text(it, 12.5f, C.TX2), ui.lp(top = 10)) }
            val flows = setup.optJSONArray("flows").objects()
            val steps = ui.column()
            fun drawSteps() {
                steps.removeAllViews()
                flows.firstOrNull { it.str("id") == flowId }?.optJSONArray("steps").strings().forEachIndexed { i, step ->
                    steps.addView(ui.text("${i + 1}. $step", 12.5f, C.TX2), ui.lp(bottom = 4))
                }
            }
            if (flows.size > 1) {
                list.addView(ui.caption("Forma de login"), ui.lp(top = 14, bottom = 8))
                val box = ui.column()
                fun drawFlows() { box.removeAllViews(); box.addView(ui.flow(flows.map { f -> ui.choice(f.str("label"), f.str("id") == flowId) { flowId = f.str("id"); drawFlows(); drawSteps() } })) }
                drawFlows(); list.addView(box)
            }
            drawSteps(); list.addView(steps, ui.lp(top = 10))

            // Login session panel
            val panel = ui.card(C.PANEL, C.LINE, 14, 12).apply { visibility = View.GONE }
            val sessionStatus = ui.text("", 13f, bold = true)
            val hints = ui.column()
            val out = ui.text("", 11.5f, 0xffd5dae5.toInt(), mono = true).apply { setTextIsSelectable(true) }
            val outBox = ScrollView(this).apply { setBackgroundColor(0xff07080a.toInt()); setPadding(dp(8), dp(6), dp(8), dp(6)); addView(out) }
            panel.addView(sessionStatus)
            panel.addView(hints, ui.lp(top = 8))
            panel.addView(outBox, ui.lp(MATCH, dp(220), top = 8))
            val reply = ui.field("Cole o código ou responda ao terminal").apply { imeOptions = EditorInfo.IME_ACTION_SEND }
            val replyRow = ui.row()
            replyRow.addView(reply, ui.lp(0, WRAP, 1f, end = 8))
            fun sendReply() {
                val text = reply.text.toString(); if (sessionId.isEmpty()) return
                reply.text.clear()
                request({ api.call("/api/login-sessions/${enc(sessionId)}/input", obj("data" to text + "\r")) }) {}
            }
            reply.setOnEditorActionListener { _, _, _ -> sendReply(); true }
            replyRow.addView(ui.action("Enviar", primary = true) { sendReply() }, ui.lp(WRAP, dp(44)))
            panel.addView(replyRow, ui.lp(top = 8))
            val keyRow = ui.row()
            listOf("Enter" to "\r", "↑" to "\u001b[A", "↓" to "\u001b[B", "Esc" to "\u001b", "Ctrl+C" to "\u0003").forEach { (k, v) ->
                keyRow.addView(ui.text(k, 12f, C.TX).apply { background = ui.shape(C.CARD2, 9, 1, C.LINE2); setPadding(dp(10), dp(7), dp(10), dp(7)); setOnClickListener { if (sessionId.isNotEmpty()) request({ api.call("/api/login-sessions/${enc(sessionId)}/input", obj("data" to v)) }) {} } }, ui.lp(WRAP, WRAP, end = 6))
            }
            panel.addView(HorizontalScrollView(this).apply { addView(keyRow) }, ui.lp(top = 6))
            var shownHints = ""
            fun renderSession(session: JSONObject) {
                panel.visibility = View.VISIBLE
                val st = session.str("status")
                sessionStatus.text = when (st) { "running" -> "Conectando… siga os passos abaixo"; "success", "completed" -> "Conta conectada"; "failed" -> "Falhou"; "stopped", "cancelled" -> "Cancelado"; "closed" -> "Terminal encerrado"; else -> st } +
                    session.str("detail").takeIf { it.isNotBlank() }?.let { " · $it" }.orEmpty()
                sessionStatus.setTextColor(when (st) { "running" -> C.LAV; "failed" -> C.RED; else -> C.GREEN })
                val h = session.optJSONObject("hints")
                val key = h?.toString().orEmpty()
                if (key != shownHints) {
                    shownHints = key; hints.removeAllViews()
                    h?.optJSONArray("links").strings().forEach { link -> hints.addView(ui.action("Abrir link de login  ↗") { openLink(link) }, ui.lp(MATCH, dp(44), bottom = 6)); hints.addView(ui.text(link, 10.5f, C.TX3).apply { maxLines = 2 }, ui.lp(bottom = 8)) }
                    h?.optJSONArray("codes").strings().forEach { code -> hints.addView(ui.text("Código: $code  · toque para copiar", 14f, C.TX, bold = true).apply { background = ui.shape(C.SELECT, 10, 1, C.SELECT_LINE); setPadding(dp(12), dp(10), dp(12), dp(10)); setOnClickListener { copyText(code) } }, ui.lp(bottom = 6)) }
                }
                val near = out.height - (outBox.scrollY + outBox.height) < dp(60)
                out.text = cleanTerminal(session.str("output").takeLast(20_000))
                if (near) outBox.post { outBox.fullScroll(View.FOCUS_DOWN) }
                if (st != "running") { sessionId = ""; loadAccounts() }
            }
            val poll = object : Runnable {
                override fun run() {
                    if (!polling || sessionId.isEmpty()) { if (polling) clock.postDelayed(this, 1500); return }
                    val id = sessionId
                    worker.execute { val r = runCatching { api.call("/api/login-sessions/${enc(id)}").optJSONObject("session") }; runOnUiThread { if (polling) { r.getOrNull()?.let { renderSession(it) }; clock.postDelayed(this, 1000) } } }
                }
            }
            fun begin(kind: String) {
                val go = {
                    request({
                        if (kind == "login" && data.optBoolean("loggedIn")) api.call("/api/accounts/${enc(accountId)}/logout", JSONObject())
                        api.call("/api/accounts/${enc(accountId)}/$kind", obj("flowId" to flowId)).optJSONObject("session")
                    }) { session -> if (session != null) { sessionId = session.str("id"); renderSession(session) } }
                }
                if (kind == "login" && data.optBoolean("loggedIn")) HDialog(this).setTitle("Reconectar?").setMessage("Isso apaga o login atual de $label e inicia um novo.").setPositiveButton("Reconectar") { _, _ -> go() }.setNegativeButton("Cancelar", null).show()
                else go()
            }
            if (!installed && setup.str("install").isNotBlank()) list.addView(ui.action("Instalar a CLI na VPS") { begin("install") }, ui.lp(MATCH, dp(46), top = 14))
            if (installed && flows.isNotEmpty()) list.addView(ui.action(if (data.optBoolean("loggedIn")) "Reconectar" else "Iniciar conexão", primary = true) { begin("login") }, ui.lp(MATCH, dp(48), top = 14))
            setup.optJSONObject("secret")?.let { secret ->
                list.addView(ui.caption(secret.str("label")), ui.lp(top = 16, bottom = 6))
                val value = ui.field(secret.str("placeholder")).apply { inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD }
                list.addView(value)
                list.addView(ui.action("Salvar chave") {
                    val v = value.text.toString().trim(); if (v.isEmpty()) return@action
                    request({ api.call("/api/accounts/${enc(accountId)}/secret", obj("value" to v)) }) { r -> value.text.clear(); accounts = r.optJSONArray("accounts").objects(); ui.toast("Chave salva.") }
                }, ui.lp(MATCH, dp(44), top = 8))
            }
            list.addView(panel, ui.lp(top = 16))
            list.addView(ui.text("O terminal de login fica no servidor. Se o provedor abrir uma página de autorização, conclua no navegador e volte aqui; o status atualiza sozinho.", 11.5f, C.TX3), ui.lp(top = 12))
            dialog.setOnDismissListener {
                polling = false
                if (sessionId.isNotEmpty()) worker.execute { runCatching { api.call("/api/login-sessions/${enc(sessionId)}", method = "DELETE") } }
                if (tab == TAB_OVERVIEW) show(TAB_OVERVIEW)
            }
            clock.postDelayed(poll, 1000)
        }
    }

    // ───────────────────────── Updates ─────────────────────────

    private var lastUpdateCheck = 0L
    private var updateDialog: Dialog? = null
    /** Automatic check on every return to the app (and while it stays open), at most every 5 minutes. */
    private fun maybeCheckUpdate() {
        val now = System.currentTimeMillis()
        if (now - lastUpdateCheck < 5 * 60_000L) return
        lastUpdateCheck = now
        checkUpdate(manual = false)
    }
    private fun checkUpdate(manual: Boolean) {
        if (manual) lastUpdateCheck = System.currentTimeMillis()
        worker.execute {
            val result = runCatching { api.call("/android-release.json?t=${System.currentTimeMillis()}") }
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                result.onFailure { if (manual) ui.toast("Não foi possível verificar atualizações.") }
                result.onSuccess { release ->
                    val installed = packageManager.getPackageInfo(packageName, 0)
                    @Suppress("DEPRECATION")
                    val versionCode = if (Build.VERSION.SDK_INT >= 28) installed.longVersionCode else installed.versionCode.toLong()
                    val latest = release.optLong("versionCode")
                    if (latest <= versionCode) { if (manual) ui.toast("Você já está na versão ${installed.versionName}, a mais recente."); return@onSuccess }
                    // "Depois" silences this version for 6 hours on automatic checks; the menu always shows it.
                    val snoozed = prefs.getLong("updateSnoozeCode", 0L) == latest && System.currentTimeMillis() < prefs.getLong("updateSnoozeUntil", 0L)
                    if (!manual && snoozed) return@onSuccess
                    if (updateDialog?.isShowing == true) return@onSuccess
                    updateDialog = HDialog(this).setTitle("Atualização disponível")
                        .setMessage("Codex Harness ${release.str("versionName")}\n\n${release.str("notes")}")
                        .setPositiveButton("Atualizar agora") { _, _ -> installUpdate(release) }
                        .setNeutralButton("Página") { _, _ -> openLink("$BASE/android.html") }
                        .setNegativeButton("Depois") { _, _ -> prefs.edit().putLong("updateSnoozeCode", latest).putLong("updateSnoozeUntil", System.currentTimeMillis() + 6 * 3600_000L).apply() }
                        .show()
                }
            }
        }
    }
}

/** Composer that turns pasted files/images (clipboard URIs, keyboard-inserted images) into attachments. */
class PasteAwareEditText(context: android.content.Context, private val onFiles: (List<Uri>) -> Unit) : EditText(context) {
    init {
        if (android.os.Build.VERSION.SDK_INT >= 31) {
            setOnReceiveContentListener(arrayOf("image/*", "video/*", "audio/*", "application/*", "text/*"), android.view.OnReceiveContentListener { view, payload ->
                val clip = payload.clip
                val uris = (0 until clip.itemCount).map { clip.getItemAt(it) }.filter { it.uri != null && it.text.isNullOrEmpty() }.mapNotNull { it.uri }
                if (uris.isNotEmpty()) { view.post { onFiles(uris) }; null } else payload // plain text keeps flowing into the field
            })
        }
    }
    override fun onTextContextMenuItem(id: Int): Boolean {
        if (id == android.R.id.paste || id == android.R.id.pasteAsPlainText) {
            val clip = (context.getSystemService(android.content.Context.CLIPBOARD_SERVICE) as android.content.ClipboardManager).primaryClip
            if (clip != null) {
                val items = (0 until clip.itemCount).map { clip.getItemAt(it) }
                val uris = items.filter { it.uri != null && it.text.isNullOrEmpty() }.mapNotNull { it.uri }
                if (uris.isNotEmpty() && items.none { !it.text.isNullOrEmpty() }) { onFiles(uris); return true }
            }
        }
        return super.onTextContextMenuItem(id)
    }
}

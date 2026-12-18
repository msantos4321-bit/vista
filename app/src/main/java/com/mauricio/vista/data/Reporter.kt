package com.mauricio.vista.data

import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.mauricio.vista.BuildConfig
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.time.Instant

/**
 * Avisa en automático cuando Vista falla, para poder arreglarlo sin adivinar:
 * - Cierres inesperados (con el detalle técnico).
 * - Por qué Android cerró la app la vez pasada (Android 11+): «no responde» (con lo que estaba haciendo
 *   cada hilo), falta de memoria, etc.
 * - Congelamientos: si la pantalla deja de responder más de 3 s, se anota qué la tenía ocupada.
 * Se manda a la base de CineCasa (tabla vista_fallos). No incluye nada personal: modelo, versión y el detalle técnico.
 */
object Reporter {
    private const val URL = "https://wnwecaapchcfhcljsvli.supabase.co/rest/v1/vista_fallos"
    private const val KEY = "sb_publishable_vnkSLd5EzN53_LBv76YxUA_QRo2u8ok"

    private lateinit var app: Context
    private lateinit var outbox: File
    private val lock = Any()

    fun init(ctx: Context) {
        app = ctx.applicationContext
        outbox = File(app.filesDir, "reportes.json")
        // Se revisa y manda en segundo plano, después de que la app ya abrió
        Thread({
            SystemClock.sleep(8_000)
            runCatching { collectExitReasons() }
            runCatching { send() }
        }, "vista-reportes").apply { priority = Thread.MIN_PRIORITY; isDaemon = true }.start()
        startWatchdog()
    }

    /** Lo llama el manejador de cierres (en el hilo que falló): se guarda en disco al instante. */
    fun crashNow(thread: String, e: Throwable) {
        runCatching { add("cierre", System.currentTimeMillis(), "hilo $thread\n" + android.util.Log.getStackTraceString(e).take(12_000), sync = true) }
    }

    /** Para otras partes de la app (por ejemplo, un video que tardó mucho en arrancar). Máximo uno cada 5 min por tipo. */
    private val lastNote = java.util.concurrent.ConcurrentHashMap<String, Long>()
    fun note(kind: String, detail: String) {
        val now = System.currentTimeMillis()
        if (now - (lastNote[kind] ?: 0L) < 5 * 60_000) return
        lastNote[kind] = now
        Thread({ runCatching { add(kind, now, detail) } }, "vista-reportes").apply { priority = Thread.MIN_PRIORITY; isDaemon = true }.start()
    }

    private fun add(kind: String, at: Long, detail: String, sync: Boolean = false) {
        synchronized(lock) {
            val a = runCatching { JSONArray(outbox.readText()) }.getOrDefault(JSONArray())
            if (a.length() >= 30) return
            a.put(JSONObject().put("kind", kind).put("at", at).put("detail", detail))
            outbox.writeText(a.toString())
        }
        if (!sync) Thread({ runCatching { send() } }, "vista-reportes").apply { priority = Thread.MIN_PRIORITY; isDaemon = true }.start()
    }

    private fun deviceInfo(): String {
        val am = app.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
        val rt = Runtime.getRuntime()
        return "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}) · RAM ${mi.totalMem / 1_048_576} MB (libre ${mi.availMem / 1_048_576}) · " +
            "límite app ${am.memoryClass} MB · usada ${(rt.totalMemory() - rt.freeMemory()) / 1_048_576} MB · núcleos ${rt.availableProcessors()}"
    }

    private fun send() {
        val items = synchronized(lock) { runCatching { JSONArray(outbox.readText()) }.getOrNull() } ?: return
        if (items.length() == 0) return
        val info = deviceInfo()
        val rows = JSONArray()
        for (i in 0 until items.length()) {
            val o = items.getJSONObject(i)
            rows.put(
                JSONObject()
                    .put("device", runCatching { License.deviceId.take(12) }.getOrDefault(""))
                    .put("model", "${Build.MANUFACTURER} ${Build.MODEL}".take(120))
                    .put("version", BuildConfig.VERSION_NAME)
                    .put("kind", o.optString("kind").take(40))
                    .put("at", Instant.ofEpochMilli(o.optLong("at")).toString())
                    .put("detail", (info + "\n" + o.optString("detail")).take(59_000)),
            )
        }
        val req = Request.Builder().url(URL)
            .header("apikey", KEY)
            .header("Prefer", "return=minimal")
            .post(rows.toString().toRequestBody("application/json".toMediaType()))
            .build()
        Net.client.newCall(req).execute().use { r ->
            if (r.isSuccessful) synchronized(lock) {
                // Se quita solo lo que se mandó (pudo llegar algo nuevo mientras tanto)
                val now = runCatching { JSONArray(outbox.readText()) }.getOrDefault(JSONArray())
                val rest = JSONArray(); for (i in items.length() until now.length()) rest.put(now.get(i))
                outbox.writeText(rest.toString())
            }
        }
    }

    /** Android 11+: por qué terminó la app las veces anteriores. */
    private fun collectExitReasons() {
        if (Build.VERSION.SDK_INT < 30) return
        val am = app.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val gp = app.getSharedPreferences("vista", Context.MODE_PRIVATE)
        val since = gp.getLong("exitSeen", 0L)
        val list = am.getHistoricalProcessExitReasons(app.packageName, 0, 15).filter { it.timestamp > since }
        if (list.isEmpty()) return
        gp.edit().putLong("exitSeen", list.maxOf { it.timestamp }).apply()
        for (x in list.sortedBy { it.timestamp }) {
            val kind = when (x.reason) {
                ApplicationExitInfo.REASON_ANR -> "no-responde"
                ApplicationExitInfo.REASON_CRASH -> "cierre-java"
                ApplicationExitInfo.REASON_CRASH_NATIVE -> "cierre-nativo"
                ApplicationExitInfo.REASON_LOW_MEMORY -> "sin-memoria"
                ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "exceso-recursos"
                ApplicationExitInfo.REASON_SIGNALED -> "terminada"
                ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "fallo-inicio"
                ApplicationExitInfo.REASON_FREEZER -> "congelada"
                else -> null
            } ?: continue
            // Cierres de fondo por memoria son normales (la app estaba escondida); solo interesan con la app a la vista
            val visible = x.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE
            if ((kind == "sin-memoria" || kind == "terminada") && !visible) continue
            val sb = StringBuilder()
            sb.append("motivo ${x.reason} · estado ${x.status} · importancia ${x.importance} · memoria PSS ${x.pss / 1024} MB, RSS ${x.rss / 1024} MB\n")
            sb.append(x.description.orEmpty()).append('\n')
            if (x.reason == ApplicationExitInfo.REASON_ANR) {
                runCatching {
                    x.traceInputStream?.bufferedReader()?.use { r ->
                        // Lo importante es el hilo principal; se manda el principio del reporte
                        val txt = r.readText()
                        val main = txt.indexOf("\"main\"")
                        sb.append(if (main >= 0) txt.substring(main).take(25_000) else txt.take(25_000))
                    }
                }
            }
            add(kind, x.timestamp, sb.toString(), sync = true)
        }
    }

    // ------------------------------------------------------------------
    // Congelamientos: un vigilante revisa que la pantalla responda
    // ------------------------------------------------------------------
    @Volatile private var lastTick = SystemClock.uptimeMillis()
    private var lastReport = 0L

    /** ¿La app está a la vista? Cuando está en segundo plano Android la congela y no es una falla. */
    private fun inForeground(): Boolean = runCatching {
        val i = ActivityManager.RunningAppProcessInfo()
        ActivityManager.getMyMemoryState(i)
        i.importance <= ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
    }.getOrDefault(true)

    private fun startWatchdog() {
        val main = Handler(Looper.getMainLooper())
        val tick = object : Runnable {
            override fun run() { lastTick = SystemClock.uptimeMillis(); main.postDelayed(this, 500) }
        }
        main.post(tick)
        Thread({
            var reportedFor = 0L
            var fgSince = SystemClock.uptimeMillis()
            while (true) {
                SystemClock.sleep(1_000)
                if (!inForeground()) { fgSince = SystemClock.uptimeMillis() + 5_000; continue }
                val stuck = SystemClock.uptimeMillis() - lastTick
                // Si la app acaba de volver al frente, el retraso es de cuando estaba dormida
                if (SystemClock.uptimeMillis() < fgSince + 6_000) { lastTick = SystemClock.uptimeMillis(); continue }
                if (stuck > 3_000 && reportedFor != lastTick) {
                    reportedFor = lastTick
                    val now = System.currentTimeMillis()
                    if (now - lastReport < 10 * 60_000) continue
                    lastReport = now
                    val st = Looper.getMainLooper().thread.stackTrace.joinToString("\n") { "  at $it" }
                    // Se espera a ver cuánto dura (y si se recupera) antes de guardarlo
                    var dur = stuck
                    while (SystemClock.uptimeMillis() - lastTick > 1_000 && dur < 20_000) { SystemClock.sleep(500); dur = SystemClock.uptimeMillis() - reportedFor }
                    runCatching { add("congelado", now, "pantalla trabada ~${dur / 1000} s · pantalla: ${screen}\n$st") }
                }
            }
        }, "vista-vigilante").apply { isDaemon = true }.start()
    }

    /** Pantalla actual (la pone la navegación) para saber dónde pasó. */
    @Volatile var screen: String = ""
}

package com.mauricio.vista.data

import android.util.Log
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.stream.StreamInfo

/**
 * Prueba automática que corre la compilación en un emulador (solo si se abre con el extra «vista_selftest»):
 * comprueba que la librería de YouTube funcione con el código optimizado y mide la velocidad de descarga.
 */
object SelfTest {
    private const val TAG = "VistaSelfTest"

    fun run() {
        Thread({
            // 1) Motor de JavaScript (lo usa YouTube para descifrar las ligas de video)
            try {
                val r = org.schabi.newpipe.extractor.utils.JavaScript.run("function f(a){return a.split('').reverse().join('')}", "f", "abc")
                Log.i(TAG, if (r == "cba") "OK javascript" else "ROTO javascript devolvió $r")
            } catch (e: Throwable) { Log.e(TAG, "ROTO javascript " + Log.getStackTraceString(e).take(3000)) }
            // 2) Parámetro «n» (si no se descifra, YouTube baja la velocidad y el video se traba)
            try {
                val tn = System.currentTimeMillis()
                val inUrl = "https://rr1---sn-abc.googlevideo.com/videoplayback?expire=1&n=AbCdEfGhIjKlMnOp&mime=audio"
                val out = org.schabi.newpipe.extractor.services.youtube.YoutubeJavaScriptPlayerManager.getUrlWithThrottlingParameterDeobfuscated("aqz-KE-bpKQ", inUrl)
                val n = Regex("[?&]n=([^&]+)").find(out)?.groupValues?.get(1)
                Log.i(TAG, (if (n != null && n != "AbCdEfGhIjKlMnOp") "OK nsig " else "NSIG sin descifrar ") + "n=$n · ${System.currentTimeMillis() - tn} ms")
            } catch (e: Throwable) {
                val broken = generateSequence(e) { it.cause }.any { it is LinkageError || it is ClassNotFoundException || it is ExceptionInInitializerError }
                Log.e(TAG, (if (broken) "ROTO nsig " else "NSIG error ") + generateSequence(e) { it.cause }.joinToString(" <- ") { it.javaClass.name + ": " + it.message?.take(200) })
            }
            val t0 = System.currentTimeMillis()
            try {
                val info = StreamInfo.getInfo(ServiceList.YouTube, Yt.watchUrl("aqz-KE-bpKQ"))
                val audio = info.audioStreams.firstOrNull { it.isUrl }
                Log.i(TAG, "OK extraccion ${System.currentTimeMillis() - t0} ms · video=${info.videoOnlyStreams.size} audio=${info.audioStreams.size} muxed=${info.videoStreams.size}")
                Log.i(TAG, "INFO audio idiomas=" + info.audioStreams.mapNotNull { runCatching { it.audioLocale?.toLanguageTag() }.getOrNull() }.distinct() + " · titulo=" + info.name + " · hlsVivo=" + !info.hlsUrl.isNullOrBlank() + " dash=" + !info.dashMpdUrl.isNullOrBlank())
                if (audio != null) {
                    val t1 = System.currentTimeMillis()
                    val url = audio.content + "&range=0-1048575"
                    val r = Net.client.newCall(okhttp3.Request.Builder().url(url).header("User-Agent", Net.UA).build()).execute()
                    val n = r.use { it.body?.bytes()?.size ?: 0 }
                    val ms = (System.currentTimeMillis() - t1).coerceAtLeast(1)
                    Log.i(TAG, "OK descarga ${r.code} · $n bytes en $ms ms · ${n / ms} KB/s")
                }
            } catch (e: Throwable) {
                val chain = generateSequence(e) { it.cause }.joinToString(" <- ") { it.javaClass.name + ": " + it.message?.take(200) }
                // Errores de código (R8 quitó algo que se usa) vs. cosas de YouTube/red (desde un servidor es normal que pida verificación)
                val broken = generateSequence(e) { it.cause }.any {
                    it is LinkageError || it is ClassNotFoundException || it is NoSuchMethodException || it is NoSuchFieldException ||
                        it is ExceptionInInitializerError || it.javaClass.name.contains("EvaluatorException") || it.javaClass.name.contains("EcmaError")
                }
                Log.e(TAG, (if (broken) "ROTO " else "RED ") + chain + "\n" + Log.getStackTraceString(e).take(4000))
            }
            Log.i(TAG, "FIN")
        }, "vista-selftest").start()
    }
}

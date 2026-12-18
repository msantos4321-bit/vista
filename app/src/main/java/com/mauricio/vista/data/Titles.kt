package com.mauricio.vista.data

import android.content.Context
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Títulos y nombres de canal en español.
 * La lista pública (RSS) de YouTube solo trae el título original, así que lo que se ve en «Nuevos» se completa
 * en segundo plano con lo que entrega el canal en español, y se guarda para no pedirlo otra vez.
 */
object Titles {
    private val titles = ConcurrentHashMap<String, String>()
    private val names = ConcurrentHashMap<String, String>()
    private val tried = ConcurrentHashMap<String, Long>()
    private var file: File? = null

    fun init(ctx: Context) {
        if (file != null) return
        val f = File(ctx.filesDir, "titulos.json")
        file = f
        runCatching {
            val o = JSONObject(f.readText())
            o.optJSONObject("t")?.let { t -> t.keys().forEach { k -> titles[k] = t.optString(k) } }
            o.optJSONObject("n")?.let { n -> n.keys().forEach { k -> names[k] = n.optString(k) } }
            o.optJSONObject("h")?.let { h -> h.keys().forEach { k -> tried[k] = h.optLong(k) } }
        }
    }

    /** Lista con los títulos y nombres en español donde ya se conocen. */
    fun apply(list: List<Video>): List<Video> = list.map { v ->
        val t = titles[v.id]
        val n = if (v.channelUrl.isBlank()) null else names[Store.channelKey(v.channelUrl)]
        if (t == null && n == null) v else v.copy(title = t ?: v.title, channel = n ?: v.channel)
    }

    fun title(v: Video): String = titles[v.id] ?: v.title

    /** Pide los canales de los videos que se ven (pocos a la vez y en calma). Devuelve true si algo cambió. */
    suspend fun hydrate(videos: List<Video>, maxChannels: Int): Boolean = withContext(Net.background) {
        val now = System.currentTimeMillis()
        val pending = videos.filter { it.channelUrl.isNotBlank() }.map { it.channelUrl }.distinct()
            .filter { now - (tried[Store.channelKey(it)] ?: 0L) > 12 * 3_600_000L }
            .take(maxChannels)
        if (pending.isEmpty()) return@withContext false
        val gate = Semaphore(3)
        val changed = java.util.concurrent.atomic.AtomicBoolean(false)
        coroutineScope {
            pending.map { url ->
                async {
                    gate.withPermit {
                        val k = Store.channelKey(url)
                        val r = runCatching { Yt.channelTitles(url) }.getOrNull()
                        // Si falló no se marca, para volver a intentar pronto
                        if (r != null) {
                            tried[k] = System.currentTimeMillis()
                            r.titles.forEach { (id, t) -> if (titles.put(id, t) != t) changed.set(true) }
                            if (r.chan.name.isNotBlank() && names.put(k, r.chan.name) != r.chan.name) changed.set(true)
                            runCatching { Store.refreshChan(Chan(url, r.chan.name, r.chan.avatar, r.chan.subs)) }
                        }
                    }
                }
            }.awaitAll()
        }
        if (changed.get()) withContext(Dispatchers.IO) { save() }
        changed.get()
    }

    private fun save() {
        val f = file ?: return
        runCatching {
            val t = JSONObject(); titles.entries.toList().takeLast(6000).forEach { t.put(it.key, it.value) }
            val n = JSONObject(); names.forEach { (k, v) -> n.put(k, v) }
            val h = JSONObject(); tried.forEach { (k, v) -> h.put(k, v) }
            f.writeText(JSONObject().put("t", t).put("n", n).put("h", h).toString())
        }
    }
}

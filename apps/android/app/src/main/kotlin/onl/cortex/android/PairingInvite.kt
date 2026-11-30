package onl.cortex.android

import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder

internal data class PairingInvite(val origin: URI, val code: String) {
    companion object {
        private val codeFormat = Regex("[0-9A-Za-z]{4}-[0-9A-Za-z]{4}")

        fun parse(link: String): PairingInvite? {
            if (link.length > 2048) return null
            return try {
                val uri = URI(link.trim())
                if (uri.scheme != "cortex" || uri.rawAuthority != "pair" ||
                    uri.rawPath !in listOf("", "/") || uri.rawFragment != null
                ) return null
                val fields = mutableMapOf<String, String>()
                for (part in uri.rawQuery?.split('&') ?: return null) {
                    val pair = part.split('=', limit = 2)
                    if (pair.size != 2 || pair[0] !in listOf("url", "code") ||
                        fields.put(pair[0], URLDecoder.decode(pair[1], "UTF-8")) != null
                    ) return null
                }
                val origin = parseOrigin(fields["url"] ?: return null) ?: return null
                val code = fields["code"]?.takeIf(codeFormat::matches) ?: return null
                PairingInvite(origin, code)
            } catch (_: URISyntaxException) {
                null
            } catch (_: IllegalArgumentException) {
                null
            }
        }

        fun parseOrigin(raw: String): URI? {
            val uri = try {
                URI(raw)
            } catch (_: URISyntaxException) {
                return null
            }
            if (uri.scheme !in listOf("https", "http") || uri.host == null ||
                uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
                uri.rawPath !in listOf("", "/") || (uri.port != -1 && uri.port !in 1..65535)
            ) return null
            return URI(uri.scheme, null, uri.host, uri.port, null, null, null)
        }
    }
}

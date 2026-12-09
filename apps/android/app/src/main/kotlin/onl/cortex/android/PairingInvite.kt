package onl.cortex.android

import java.net.URI
import java.net.URISyntaxException
import java.net.URLDecoder

internal data class PairingInvite(val origin: URI, val code: String) {
    companion object {
        private val codeFormat = Regex("[0-9A-Za-z]{4}-[0-9A-Za-z]{4}")
        const val CLEARTEXT_WARNING = "This connection is not encrypted. Cortex sends its device token to whatever answers at this address, including after this phone moves to another network, so use it only on a network you trust."
        const val PUBLIC_HTTP_REFUSAL = "This HTTP address does not match a local address format. Use HTTPS."
        const val ORIGIN_REFUSAL = "Android pairing and requests require a valid HTTPS origin, or HTTP on a local address."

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
            val host = uri.host ?: return null
            if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null ||
                uri.rawPath !in listOf("", "/") || (uri.port != -1 && uri.port !in 1..65535) ||
                (uri.scheme != "https" && !(uri.scheme == "http" && isLocalAddress(host)))
            ) return null
            return try {
                URI(uri.scheme, null, host, uri.port, null, null, null)
            } catch (_: URISyntaxException) {
                null
            }
        }

        fun cleartextWarning(origin: URI): String? =
            if (origin.scheme == "http") CLEARTEXT_WARNING else null

        fun refusal(raw: String): String {
            val uri = try {
                URI(raw)
            } catch (_: URISyntaxException) {
                null
            }
            if (uri?.scheme == "http" && uri.host != null && !isLocalAddress(uri.host)) return PUBLIC_HTTP_REFUSAL
            return ORIGIN_REFUSAL
        }

        fun problem(link: String): String {
            val origin = embeddedOrigin(link) ?: link.trim()
            val uri = try {
                URI(origin)
            } catch (_: URISyntaxException) {
                null
            }
            if (uri?.scheme == "http" && uri.host != null && !isLocalAddress(uri.host)) return PUBLIC_HTTP_REFUSAL
            return "Open or paste a current Cortex pairing link for an HTTPS host, or for HTTP on a local address."
        }

        fun isLocalAddress(host: String): Boolean {
            val name = host.lowercase()
            if (name.isEmpty() || name.endsWith(".")) return false
            val bare = if (name.startsWith("[") && name.endsWith("]")) name.substring(1, name.lastIndex) else name
            if (bare.isEmpty()) return false
            if (':' in bare) return localIpv6(bare)
            // An all-digit or 0x host is a numeric address, not a name without a dot.
            if (bare.all { it in '0'..'9' }) return false
            if (bare.startsWith("0x") && bare.length > 2 && bare.substring(2).all { it in '0'..'9' || it in 'a'..'f' }) {
                return false
            }
            val ipv4 = ipv4Local(bare)
            if (ipv4 != null) return ipv4
            return localDnsName(bare)
        }

        private fun ipv4Local(host: String): Boolean? {
            val parts = host.split('.')
            if (parts.size != 4) return null
            val octets = IntArray(4)
            for (index in 0..3) {
                val part = parts[index]
                if (part.isEmpty() || part.length > 3 || part.any { it !in '0'..'9' }) return null
                if (part.length > 1 && part[0] == '0') return false
                val value = part.toInt()
                if (value !in 0..255) return false
                octets[index] = value
            }
            val a = octets[0]
            val b = octets[1]
            if (a == 127) return true // loopback 127/8
            if (a == 10) return true // 10/8
            if (a == 172 && b in 16..31) return true // 172.16/12
            if (a == 192 && b == 168) return true // 192.168/16
            if (a == 169 && b == 254) return true // 169.254/16
            if (a == 100 && b in 64..127) return true // 100.64/10
            return false
        }

        private fun localIpv6(host: String): Boolean {
            val zone = host.indexOf('%')
            val bare = if (zone < 0) host else host.substring(0, zone)
            if (bare.isEmpty() || zone == host.length - 1) return false
            val bytes = ipv6Bytes(bare) ?: return false
            if ((0..14).all { bytes[it] == 0.toByte() } && bytes[15] == 1.toByte()) return true // loopback ::1
            val b0 = bytes[0].toInt() and 0xff
            val b1 = bytes[1].toInt() and 0xff
            if (b0 == 0xfe && (b1 and 0xc0) == 0x80) return true // fe80::/10
            if ((b0 and 0xfe) == 0xfc) return true // fc00::/7
            return false
        }

        private fun ipv6Bytes(host: String): ByteArray? {
            if (host.isEmpty() || '.' in host || '%' in host) return null
            val mark = host.indexOf("::")
            if (mark >= 0 && host.indexOf("::", mark + 2) >= 0) return null
            val left = hexGroups(if (mark < 0) host else host.substring(0, mark)) ?: return null
            val right = hexGroups(if (mark < 0) "" else host.substring(mark + 2)) ?: return null
            val groups = if (mark < 0) {
                if (left.size != 8) return null
                left
            } else {
                if (left.size + right.size > 7) return null
                IntArray(8).also { out ->
                    if (left.isNotEmpty()) left.copyInto(out, 0)
                    if (right.isNotEmpty()) right.copyInto(out, 8 - right.size)
                }
            }
            val bytes = ByteArray(16)
            for (index in 0..7) {
                bytes[index * 2] = (groups[index] shr 8).toByte()
                bytes[index * 2 + 1] = (groups[index] and 0xff).toByte()
            }
            return bytes
        }

        private fun hexGroups(text: String): IntArray? {
            if (text.isEmpty()) return IntArray(0)
            val groups = ArrayList<Int>(8)
            var index = 0
            while (index <= text.length) {
                val colon = text.indexOf(':', index)
                val end = if (colon < 0) text.length else colon
                if (end == index || end - index > 4) return null
                var value = 0
                for (cursor in index until end) {
                    val digit = when (val ch = text[cursor]) {
                        in '0'..'9' -> ch - '0'
                        in 'a'..'f' -> ch - 'a' + 10
                        in 'A'..'F' -> ch - 'A' + 10
                        else -> return null
                    }
                    value = (value shl 4) or digit
                }
                groups.add(value)
                if (end == text.length) break
                index = end + 1
                if (index == text.length) return null
            }
            return groups.toIntArray()
        }

        // .local or a name without a dot
        private fun localDnsName(name: String): Boolean {
            if (name.isEmpty()) return false
            fun labelOk(label: String) =
                label.isNotEmpty() && label.all { it in 'a'..'z' || it in '0'..'9' || it == '-' || it == '_' }
            if (name.endsWith(".local")) {
                val head = name.removeSuffix(".local")
                return head.isNotEmpty() && head.split('.').all(::labelOk)
            }
            return '.' !in name && labelOk(name)
        }

        private fun embeddedOrigin(link: String): String? {
            if (link.length > 2048) return null
            val uri = try {
                URI(link.trim())
            } catch (_: URISyntaxException) {
                return null
            }
            val query = uri.rawQuery ?: return null
            for (part in query.split('&')) {
                val pair = part.split('=', limit = 2)
                if (pair.size == 2 && pair[0] == "url") {
                    return try {
                        URLDecoder.decode(pair[1], "UTF-8")
                    } catch (_: IllegalArgumentException) {
                        null
                    }
                }
            }
            return null
        }
    }
}

// Design tokens, generated from the same source as the browser app's tokens.css. Do not edit by hand.

import SwiftUI
#if canImport(UIKit)
import UIKit
#elseif canImport(AppKit)
import AppKit
#endif

public enum HouseTheme {
    public enum Palette {
        public static let bg = Color(houseLight: 0xFAFAFA, dark: 0x14161A)
        public static let surface = Color(houseLight: 0xFFFFFF, dark: 0x1C1F25)
        public static let ink = Color(houseLight: 0x1A1A1A, dark: 0xECECEE)
        public static let inkMuted = Color(houseLight: 0x55595F, dark: 0xA5ABB5)
        public static let border = Color(houseLight: 0xD8DADE, dark: 0x2C3039)
        public static let borderStrong = Color(houseLight: 0x7C828C, dark: 0x6E7683)
        public static let focus = Color(houseLight: 0x0B5FFF, dark: 0x7AA2FF)
        public static let accent = Color(houseLight: 0x0B5FFF, dark: 0x7AA2FF)
        public static let accentInk = Color(houseLight: 0xFFFFFF, dark: 0x0B0D10)
        public static let danger = Color(houseLight: 0xD70015, dark: 0xFF6961)
        public static let success = Color(houseLight: 0x188236, dark: 0x30DB5B)
        public static let warning = Color(houseLight: 0x9A5B00, dark: 0xFFB340)
        public static let shadowInk = Color(houseLight: 0x000000, dark: 0x000000)
    }
    public enum Space {
        public static let xxs: CGFloat = 4
        public static let xs: CGFloat = 8
        public static let sm: CGFloat = 12
        public static let md: CGFloat = 16
        public static let lg: CGFloat = 24
        public static let xl: CGFloat = 32
        public static let xxl: CGFloat = 48
        public static let xxxl: CGFloat = 64
    }
    public enum Radius {
        public static let sm: CGFloat = 4
        public static let md: CGFloat = 8
        public static let lg: CGFloat = 12
        public static let xl: CGFloat = 16
        public static let xxl: CGFloat = 24
        public static let full: CGFloat = 9999
    }
    public enum HitTarget {
        public static let floor: CGFloat = 24
        public static let desktop: CGFloat = 40
        public static let touch: CGFloat = 44
    }
    public enum Motion {
        public static let fast: Double = 0.15
        public static let enter: Double = 0.3
        public static let exit: Double = 0.15
        public static let stagger: Double = 0.1
        public static let pressScale: CGFloat = 0.96
        public static func standard(duration: Double = Motion.enter) -> Animation {
            .timingCurve(0.2, 0, 0, 1, duration: duration)
        }
    }
}

extension Color {
    fileprivate init(houseLight light: UInt32, dark: UInt32) {
        #if canImport(UIKit) && !os(watchOS)
        self.init(uiColor: UIColor { traits in
            UIColor(houseHex: traits.userInterfaceStyle == .dark ? dark : light)
        })
        #elseif canImport(AppKit)
        self.init(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            return NSColor(houseHex: isDark ? dark : light)
        })
        #else
        // watchOS UI is always dark; other platforms without UIKit/AppKit get the house default.
        #if os(watchOS)
        let hex = dark
        #else
        let hex = light
        #endif
        self.init(red: Double((hex >> 16) & 0xFF) / 255, green: Double((hex >> 8) & 0xFF) / 255,
                  blue: Double(hex & 0xFF) / 255)
        #endif
    }
}

#if canImport(UIKit) && !os(watchOS)
extension UIColor {
    fileprivate convenience init(houseHex hex: UInt32) {
        self.init(red: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
#elseif canImport(AppKit)
extension NSColor {
    fileprivate convenience init(houseHex hex: UInt32) {
        self.init(srgbRed: CGFloat((hex >> 16) & 0xFF) / 255, green: CGFloat((hex >> 8) & 0xFF) / 255,
                  blue: CGFloat(hex & 0xFF) / 255, alpha: 1)
    }
}
#endif

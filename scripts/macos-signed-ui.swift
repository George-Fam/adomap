import ApplicationServices
import CoreGraphics
import Foundation

func attr(_ e: AXUIElement, _ name: String) -> CFTypeRef? {
  var v: CFTypeRef?
  return AXUIElementCopyAttributeValue(e, name as CFString, &v) == .success ? v : nil
}

func text(_ e: AXUIElement, _ name: String) -> String {
  ((attr(e, name) as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
}

func labels(_ e: AXUIElement) -> [String] {
  [text(e, "AXTitle"), text(e, "AXDescription")].filter { !$0.isEmpty }
}

func walk(_ e: AXUIElement, _ depth: Int, _ visit: (AXUIElement, Int) -> Bool) -> Bool {
  if visit(e, depth) { return true }
  if depth > 60 { return false }
  for c in (attr(e, "AXChildren") as? [AXUIElement]) ?? [] {
    if walk(c, depth + 1, visit) { return true }
  }
  return false
}

func windows(_ pid: pid_t) -> [AXUIElement] {
  let app = AXUIElementCreateApplication(pid)
  AXUIElementSetMessagingTimeout(app, 5)
  return (attr(app, "AXWindows") as? [AXUIElement]) ?? []
}

func find(_ pid: pid_t, _ match: (AXUIElement) -> Bool) -> AXUIElement? {
  var found: AXUIElement?
  for w in windows(pid) {
    let done = walk(w, 0) { e, _ in
      if match(e) {
        found = e
        return true
      }
      return false
    }
    if done { break }
  }
  return found
}

func fail(_ message: String) -> Never {
  FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
  exit(1)
}

let args = CommandLine.arguments
switch args[1] {
case "windows":
  let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
  let list = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
  let system = ["Dock", "Window Server", "Control Center", "ControlCenter", "SystemUIServer", "Spotlight"]
  for w in list {
    let owner = w[kCGWindowOwnerName as String] as? String ?? "?"
    if system.contains(owner) { continue }
    let name = w[kCGWindowName as String] as? String ?? ""
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
    let bounds = w[kCGWindowBounds as String] as? [String: Any] ?? [:]
    let width = (bounds["Width"] as? NSNumber)?.intValue ?? 0
    let height = (bounds["Height"] as? NSNumber)?.intValue ?? 0
    print("window: \(owner) | \(name) | layer \(layer) | \(width)x\(height)")
  }
case "trusted":
  print("accessibility allowed: \(AXIsProcessTrusted())")
case "tree":
  var n = 0
  for w in windows(pid_t(args[2])!) {
    _ = walk(w, 0) { e, depth in
      n += 1
      let role = text(e, "AXRole")
      let shown = role == "AXStaticText" ? [text(e, "AXValue")] : labels(e)
      print(String(repeating: " ", count: depth) + role + " " + text(e, "AXSubrole") + " " + shown.joined(separator: " / "))
      return n > 600
    }
  }
case "press":
  let pid = pid_t(args[2])!
  let roles = ["AXRadioButton", "AXTab", "AXButton", "AXMenuButton", "AXPopUpButton"]
  var hit: AXUIElement?
  for role in roles where hit == nil {
    hit = find(pid, { text($0, "AXRole") == role && labels($0).contains(args[3]) })
  }
  guard let e = hit else {
    fail("no button \(args[3])")
  }
  let r = AXUIElementPerformAction(e, "AXPress" as CFString)
  if r != .success { fail("press \(args[3]): error \(r.rawValue)") }
  print("pressed \(args[3])")
case "fill":
  guard let value = readLine() else { fail("nothing to type") }
  guard let e = find(pid_t(args[2])!, { text($0, "AXSubrole") == "AXSecureTextField" }) else {
    fail("no password field")
  }
  _ = AXUIElementSetAttributeValue(e, "AXFocused" as CFString, kCFBooleanTrue)
  usleep(300_000)
  let r = AXUIElementSetAttributeValue(e, "AXValue" as CFString, value as CFString)
  usleep(300_000)
  let length = ((attr(e, "AXValue") as? String) ?? "").count
  print("fill: result \(r.rawValue), length shown \(length)")
  if r != .success || length == 0 {
    for unit in value.utf16 {
      for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
        var u = unit
        event?.keyboardSetUnicodeString(stringLength: 1, unicodeString: &u)
        event?.post(tap: .cghidEventTap)
      }
      usleep(15_000)
    }
    usleep(300_000)
    print("fill: typed, length shown \(((attr(e, "AXValue") as? String) ?? "").count)")
  }
default:
  fail("unknown command")
}

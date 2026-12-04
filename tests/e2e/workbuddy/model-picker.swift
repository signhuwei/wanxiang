// Read-only macOS probe for the open native WorkBuddy 5.11.3 model picker.
import AppKit
import ApplicationServices
import Security

struct Failure: LocalizedError {
    let message: String
    init(_ message: String) { self.message = message }
    var errorDescription: String? { message }
}

struct Item {
    let labels: Set<String>
    let enabled: Bool?
}

let automaticModes: Set<String> = ["auto", "自动", "自动模式", "快速", "均衡", "极致"]

func verify(_ items: [Item], selection: String, allowed: Set<String>) throws {
    guard !allowed.isEmpty, allowed.allSatisfy({ !$0.isEmpty && !automaticModes.contains($0.lowercased()) }) else {
        throw Failure("The contract must name explicit models.")
    }
    guard allowed.contains(selection) else { throw Failure("Selected model is outside the contract.") }
    var found = Set<String>()
    var extra: [String] = []
    for item in items {
        guard let enabled = item.enabled else { throw Failure("Cannot establish whether a menu item is enabled.") }
        if !enabled { continue }
        guard item.labels.count == 1, let name = item.labels.first else {
            throw Failure("An enabled menu item has missing or ambiguous labels.")
        }
        if !allowed.contains(name) { extra.append(name); continue }
        guard found.insert(name).inserted else { throw Failure("Two enabled items have the same model label.") }
    }
    if !extra.isEmpty { throw Failure("Enabled items outside contract: " + extra.joined(separator: ", ")) }
    guard found == allowed else { throw Failure("One or more contract models are missing or disabled.") }
}

struct Fragment {
    let text: String
    let icon: Bool
}

// The native AX row name combines an optional logo caption, the name, a price badge and its multiplier.
func modelLabel(_ summary: Set<String>, _ parts: [Fragment]) throws -> Set<String> {
    let text = parts.filter { !$0.icon }.map(\.text)
    guard let name = text.first else { return summary }
    let metadata = ["限时免费", "夜间折扣", "订阅优先"]
    guard text.dropFirst().allSatisfy({ $0 == name || metadata.contains($0) ||
            $0.range(of: #"^[0-9]+(\.[0-9]+)?x$"#, options: .regularExpression) != nil }) else {
        throw Failure("Unrecognized information following a model name.")
    }
    let representations = Set([name, parts.map(\.text).joined(separator: " "), text.joined(separator: " ")])
    guard summary.isSubset(of: representations) else { throw Failure("Menu row label disagrees with its visible text.") }
    return [name]
}

// Only inspect the named signed process, including every AX subtree read from it.
func requireBuild(_ pid: pid_t, bundle: URL) throws {
    let id = "com.tencent.workbuddy.mac"
    let target = bundle.appendingPathComponent("Contents/MacOS/Electron").resolvingSymlinksInPath()
    guard let app = NSRunningApplication(processIdentifier: pid), app.bundleIdentifier == id,
          app.executableURL?.resolvingSymlinksInPath().path == target.path else {
        throw Failure("PID is not the specified WorkBuddy bundle.")
    }
    var code: SecCode?
    var req: SecRequirement?
    let attrs = [kSecGuestAttributePid as String: NSNumber(value: pid)] as CFDictionary
    let expression = #"anchor apple generic and identifier "com.tencent.workbuddy.mac" and certificate leaf[subject.OU] = "FN2V63AD2J" and cdhash H"02e7205f7fdabd1b030694c8aedf3408cf49e39b""#
    let flags = SecCSFlags()
    guard SecCodeCopyGuestWithAttributes(nil, attrs, flags, &code) == errSecSuccess, let code,
          SecRequirementCreateWithString(expression as CFString, flags, &req) == errSecSuccess, let req,
          SecCodeCheckValidity(code, flags, req) == errSecSuccess else {
        throw Failure("The process signature does not match the tested WorkBuddy build.")
    }
}

func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    if result == .noValue || result == .attributeUnsupported { return nil }
    guard result == .success else { throw Failure("AX read failed for \(name) (\(result.rawValue)).") }
    return value
}

func elementAttribute(_ element: AXUIElement, _ name: String) throws -> AXUIElement {
    guard let value = try attribute(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
        throw Failure("Missing AX element for \(name).")
    }
    return value as! AXUIElement
}

func inspect(_ pid: pid_t, allowed: Set<String>) throws {
    guard AXIsProcessTrusted() else { throw Failure("The QA caller requires macOS Accessibility access.") }
    let app = AXUIElementCreateApplication(pid)
    let window = try elementAttribute(app, kAXFocusedWindowAttribute)
    var budget = 4500
    func role(_ element: AXUIElement, depth: Int) throws -> String {
        budget -= 1
        var owner: pid_t = 0
        guard budget >= 0, depth <= 75, AXUIElementGetPid(element, &owner) == .success, owner == pid,
              let value = try attribute(element, kAXRoleAttribute) as? String else {
            throw Failure("Cannot establish a complete AX tree owned by the specified process.")
        }
        return value
    }
    func children(_ element: AXUIElement) throws -> [AXUIElement] {
        guard let value = try attribute(element, kAXChildrenAttribute) else { return [] }
        guard let list = value as? [AXUIElement] else { throw Failure("Invalid child list.") }
        return list
    }
    func labels(_ element: AXUIElement, fields: [String]) throws -> Set<String> {
        let strings = try fields.compactMap { try attribute(element, $0) as? String }
        return Set(strings.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
    }

    let prefix = "Select model: "
    var menus = [(AXUIElement, String)]()
    func locate(_ node: AXUIElement, depth: Int) throws {
        switch try role(node, depth: depth) {
        case "AXMenu":
            for label in try labels(node, fields: [kAXTitleAttribute, kAXDescriptionAttribute]) where label.hasPrefix(prefix) {
                menus.append((node, String(label.dropFirst(prefix.count))))
            }
        case "AXStaticText", "AXTextField", "AXTextArea", "AXSecureTextField", "AXMenuBar", "AXImage": break
        default:
            for child in try children(node) { try locate(child, depth: depth + 1) }
        }
    }
    try locate(window, depth: 0)
    guard menus.count == 1 else { throw Failure("Open exactly one model picker in the target window.") }
    let (menu, selection) = menus[0]
    var items = [Item]()
    func actions(_ node: AXUIElement) throws -> Set<String> {
        var value: CFArray?
        guard AXUIElementCopyActionNames(node, &value) == .success, let names = value as? [String] else {
            throw Failure("Cannot inspect the actions of a menu control.")
        }
        // Chromium also advertises the native context menu on static text and images.
        return Set(names).subtracting(["AXScrollToVisible", "AXShowMenu"])
    }
    func requireStructural(_ node: AXUIElement) throws {
        guard try actions(node).isEmpty else { throw Failure("Unexpected action on a menu label or group.") }
    }
    func fragments(_ node: AXUIElement, depth: Int) throws -> [Fragment] {
        let kind = try role(node, depth: depth)
        try requireStructural(node)
        switch kind {
        case "AXStaticText", "AXImage":
            let values = try labels(node, fields: [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
            guard values.count <= 1 else { throw Failure("Ambiguous label on a menu item.") }
            return values.map { Fragment(text: $0, icon: kind == "AXImage") }
        case "AXGroup", "AXGenericElement":
            return try children(node).flatMap { try fragments($0, depth: depth + 1) }
        default: throw Failure("Unrecognized content inside a menu item (\(kind)).")
        }
    }
    func readMenu(_ node: AXUIElement, depth: Int) throws {
        let kind = try role(node, depth: depth)
        switch kind {
        case "AXMenuItem":
            let enabled = try attribute(node, kAXEnabledAttribute) as? Bool
            if enabled == true {
                guard try actions(node).subtracting(["AXCancel"]) == ["AXPress"] else { throw Failure("Unrecognized action on a menu item.") }
            }
            let summary = try labels(node, fields: [kAXTitleAttribute, kAXDescriptionAttribute, kAXValueAttribute])
            let parts = try children(node).flatMap { try fragments($0, depth: depth + 1) }
            items.append(Item(labels: try modelLabel(summary, parts), enabled: enabled))
        case "AXGroup", "AXGenericElement":
            try requireStructural(node)
            let members = try children(node)
            for child in members { try readMenu(child, depth: depth + 1) }
        case "AXStaticText":
            try requireStructural(node)
            let heading = try labels(node, fields: [kAXValueAttribute, kAXTitleAttribute, kAXDescriptionAttribute])
            guard heading == ["自定义模型"] else { throw Failure("Unexpected text outside a model menu item.") }
        case "AXSeparator", "AXSplitter":
            try requireStructural(node)
            guard try children(node).isEmpty else { throw Failure("Unexpected controls in a menu divider.") }
        default: throw Failure("Unrecognized model menu control (\(kind)).")
        }
    }
    for child in try children(menu) { try readMenu(child, depth: 0) }
    guard CFEqual(try elementAttribute(app, kAXFocusedWindowAttribute), window) else { throw Failure("Focus changed.") }
    try verify(items, selection: selection, allowed: allowed)
}

func selfTest() throws {
    let name = "onex-qa"
    let granted: Set<String> = [name]
    let ok = Item(labels: Set([name, name]), enabled: true)
    let cases: [(String, [Item], String, Set<String>, Bool)] = [
        ("repeated title and visible label", [ok], name, granted, true),
        ("disabled built-in", [ok, Item(labels: ["Hy4"], enabled: false)], name, granted, true),
        ("enabled built-in", [ok, Item(labels: ["Hy4"], enabled: true)], name, granted, false),
        ("unknown enabled state", [ok, Item(labels: ["Hy4"], enabled: nil)], name, granted, false),
        ("unknown row", [ok, Item(labels: [], enabled: true)], name, granted, false),
        ("ambiguous row", [Item(labels: [name, "Hy4"], enabled: true)], name, granted, false),
        ("empty menu", [], name, granted, false),
        ("duplicate enabled entries", [ok, ok], name, granted, false),
        ("stale selection", [ok], "Hy4", granted, false),
        ("missing grant", [ok], name, [name, "model-b"], false),
    ] + automaticModes.map { ("active mode " + $0, [ok, Item(labels: [$0], enabled: true)], name, granted, false) }
    for (label, rows, current, allowed, shouldPass) in cases {
        let passed: Bool
        do { try verify(rows, selection: current, allowed: allowed); passed = true } catch { passed = false }
        if passed != shouldPass { throw Failure("Failed fixture: \(label)") }
    }
    let examples: [(Set<String>, [Fragment], Set<String>?)] = [
        (["快速 快速 0.15x"], [Fragment(text: "快速", icon: true), Fragment(text: "快速", icon: false),
             Fragment(text: "0.15x", icon: false)], ["快速"]),
        (["Hy4 flash 限时免费 0.00x"], ["Hy4 flash", "限时免费", "0.00x"].map { Fragment(text: $0, icon: false) }, ["Hy4 flash"]),
        (["onex-qa 1.00x"], [name, "1.00x"].map { Fragment(text: $0, icon: false) }, granted),
        (["Hy4"], [Fragment(text: name, icon: false)], nil),
        ([name], [name, "Hy4"].map { Fragment(text: $0, icon: false) }, nil)
    ]
    for (summary, parts, expected) in examples {
        if (try? modelLabel(summary, parts)) != expected { throw Failure("Failed native row normalization fixture.") }
    }
    print("Passed \(cases.count + examples.count) picker fixtures.")
}

do {
    let args = Array(CommandLine.arguments.dropFirst())
    if args == ["--self-test"] { try selfTest() }
    else {
        guard args.count >= 3, let pid = pid_t(args[0]), pid > 0, args[1].hasPrefix("/"), args[1].hasSuffix(".app") else {
            throw Failure("Usage: swift model-picker.swift <PID> <absolute WorkBuddy.app path> <allowed model> [more models]")
        }
        let bundle = URL(fileURLWithPath: args[1], isDirectory: true)
        try requireBuild(pid, bundle: bundle)
        let allowed = Set(args.dropFirst(2))
        try inspect(pid, allowed: allowed)
        try requireBuild(pid, bundle: bundle)
        print("Visible picker passed for \(allowed.count) contract model(s).")
    }
} catch {
    FileHandle.standardError.write(Data((error.localizedDescription + "\n").utf8))
    exit(1)
}

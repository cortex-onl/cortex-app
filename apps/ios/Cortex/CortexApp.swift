import SwiftUI

@main
struct CortexApp: App {
    @State private var model = AppModel()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(model)
                .tint(HouseTheme.Palette.accent)
                .onAppear { model.start() }
                .onOpenURL { url in
                    if (url.scheme?.lowercased() == "cortex" && url.host?.lowercased() == "pair") || Pairing.parse(url.absoluteString) != nil {
                        Task {
                            do { try await model.pair(link: url.absoluteString); model.failure = nil }
                            catch let error as ApiFailure { model.failure = error }
                            catch { model.failure = ApiFailure.unreachable(error) }
                        }
                    } else if let route = Route(link: url) {
                        model.path = route.stack
                    }
                }
                .onChange(of: scenePhase) { _, phase in
                    // iOS suspends the stream in the background. Coming back, reconnect and catch up.
                    if phase == .active { model.connect() }
                }
        }
    }
}

struct RootView: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        @Bindable var model = model
        Group {
            if model.pairing == nil {
                PairView()
            } else {
                NavigationStack(path: $model.path) {
                    HomeView()
                        .navigationDestination(for: Route.self) { route in
                            switch route {
                            case .session(let id): SessionView(id: id)
                            case .terminal(let id): TerminalView(sessionID: id)
                            case .newSession: NewSessionView()
                            case .race(let id): RaceView(id: id)
                            case .plans: PlansView()
                            case .plan(let id): PlanView(id: id)
                            case .changes(let id): ChangesView(id: id)
                            case .turnChanges(let id, let turn): ChangesView(id: id, turn: turn)
                            }
                        }
                }
            }
        }
        .background(HouseTheme.Palette.bg)
        .safeAreaInset(edge: .top, spacing: 0) {
            if let failure = model.failure {
                FailureBanner(failure: failure) { model.failure = nil }
            }
        }
    }
}

/// A refusal, in the host's own words: what went wrong, then what to do about it.
struct FailureBanner: View {
    let failure: ApiFailure
    let dismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: HouseTheme.Space.sm) {
            VStack(alignment: .leading, spacing: HouseTheme.Space.xxs) {
                Text(failure.message).font(.subheadline.weight(.semibold)).foregroundStyle(HouseTheme.Palette.ink)
                if let fix = failure.fix, !fix.isEmpty {
                    Text(fix).font(.footnote).foregroundStyle(HouseTheme.Palette.inkMuted)
                }
            }
            Spacer(minLength: 0)
            Button("Dismiss", action: dismiss)
                .font(.footnote)
                .frame(minHeight: HouseTheme.HitTarget.touch)
        }
        .padding(.horizontal, HouseTheme.Space.md)
        .padding(.vertical, HouseTheme.Space.xs)
        .background(HouseTheme.Palette.surface)
        .overlay(alignment: .bottom) { Rectangle().fill(HouseTheme.Palette.danger).frame(height: 2) }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isStaticText)
    }
}

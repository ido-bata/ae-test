# Browser and Electron

- Use headless Playwright/CDP when equivalent. Observe DOM/frame, popup/page and dialog events. Register dialog handler before trigger; Playwright may auto-dismiss JavaScript dialogs by default. Assert intended accept/cancel behavior. Browser chrome and OS dialogs are separate.
- Electron renderer tests cover renderer semantics. Actual native behavior requires actual app, scoped capture and main-process/native automation. Playwright Electron does not intercept native dialog APIs; mocks prove only app-side contracts. Select the relevant native OS reference for native surfaces.

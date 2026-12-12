# Windows

Prefer supported UI Automation Invoke/Value/Window patterns and target-scoped capture. A UIA provider can block on modal; use bounded independent observation. SendInput/global foreground activation is Level 3, not background. Some providers restore/activate windows; measure actual effects. Locked desktop, disconnected RDP, Session 0 or secure desktop may prevent UIA/capture; do not bypass UIPI, secure desktop or lock.

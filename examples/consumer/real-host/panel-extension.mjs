// Panel-lane fixture extension for the real-host consumer example
// (ae-test #153). Build the host script once, then point
// ae-test.panel.config.json's "hostScript" at the output:
//
//   npx ae-a8n extension build \
//     --extension real-host/panel-extension.mjs \
//     --out real-host/panel-host.jsx
//
// Method sources are ExtendScript (ES3) executed inside After Effects.
// The palette is a resizable ScriptUI window — the representative panel
// target of the upstream ae-a8n panel contract.
export default {
  name: "ae-test-panel-fixture",
  version: "1.0.0",
  methods: [
    {
      name: "aetest.panel.show",
      source: `function (params) {
        var p = params || {};
        if (typeof $.global.__aetestPanel === "undefined" || $.global.__aetestPanel === null) {
          var w = new Window("palette", "AETest Panel", undefined, { resizeable: true });
          w.orientation = "column";
          w.alignChildren = ["fill", "top"];
          w.add("statictext", undefined, "ae-test panel fixture");
          w.add("button", undefined, "noop");
          $.global.__aetestPanel = w;
        }
        var win = $.global.__aetestPanel;
        win.size = { width: p.width || 400, height: p.height || 300 };
        win.location = { x: p.x || 80, y: p.y || 80 };
        win.show();
        win.active = true;
        return { shown: true, size: { width: win.size.width, height: win.size.height } };
      }`,
    },
    {
      name: "aetest.panel.hide",
      source: `function () {
        if (typeof $.global.__aetestPanel !== "undefined" && $.global.__aetestPanel !== null) {
          $.global.__aetestPanel.hide();
          return { hidden: true };
        }
        return { hidden: false };
      }`,
    },
    {
      name: "aetest.panel.readback",
      source: `function () {
        if (typeof $.global.__aetestPanel === "undefined" || $.global.__aetestPanel === null) {
          return null;
        }
        var win = $.global.__aetestPanel;
        return {
          size: { width: win.size.width, height: win.size.height },
          bounds: win.bounds,
          visible: win.visible === true
        };
      }`,
    },
  ],
};

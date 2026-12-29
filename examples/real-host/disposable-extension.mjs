export default {
  name: "ae-test-disposable-fixture",
  version: "1.0.0",
  methods: [
    {
      name: "aetest.createDisposable",
      source: String.raw`function (params) {
        var p = app.project;
        if (!p || p.file !== null || p.dirty !== false || p.numItems !== 0 || p.revision !== 1) {
          throw new Error("Disposable fixture requires a fresh, clean, untitled project");
        }
        if (typeof p.save !== "function") {
          throw new Error("Disposable fixture requires Project.save");
        }
        if (!params || typeof params.folder !== "string" || !/[\\/]ae-test-[A-Za-z0-9]{6}$/.test(params.folder)) {
          throw new Error("Disposable fixture requires the generated output folder");
        }
        var folder = new Folder(params.folder);
        var path = folder.fsName + "/fixture.aep";
        var file = new File(path);
        var destinationFolder = new Folder(path);
        function destinationIsFresh() {
          return folder.fsName === params.folder && folder.exists && folder.alias !== true &&
            file.parent.fsName === folder.fsName && !file.exists &&
            file.alias !== true && !destinationFolder.exists && destinationFolder.alias !== true;
        }
        if (!destinationIsFresh()) {
          throw new Error("Disposable fixture destination is missing, aliased, or occupied");
        }
        var comp = p.items.addComp("Main", 320, 180, 1, 1, 30);
        if (app.project !== p || p.numItems !== 1 || p.item(1) !== comp ||
            p.revision !== 2 || p.dirty !== true || p.file !== null || !destinationIsFresh()) {
          throw new Error("Disposable fixture changed before save");
        }
        p.save(file);
        if (app.project !== p || p.dirty !== false || !p.file ||
            p.file.fsName !== file.fsName || p.file.alias === true || !file.exists || file.alias === true) {
          throw new Error("Disposable fixture save was not confirmed");
        }
        return { saved: true };
      }`,
    },
    {
      name: "aetest.checkWidth",
      source: `function (params) {
        if (!params || params.width !== 320) {
          throw new Error("Disposable fixture width must be 320");
        }
        return 320;
      }`,
    },
  ],
};

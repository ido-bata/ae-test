export default {
  name: "ae-test-receiver-verify",
  version: "1.0.0",
  methods: [
    {
      name: "aeverify.ping",
      source: String.raw`function (params) {
        return "pong:" + app.version;
      }`,
    },
    {
      name: "aeverify.fail",
      source: String.raw`function (params) {
        throw new Error("aeverify intentional failure");
      }`,
    },
    {
      name: "aeverify.sleep",
      source: String.raw`function (params) {
        var ms = params && typeof params.ms === "number" ? params.ms : 1000;
        $.sleep(ms);
        return ms;
      }`,
    },
  ],
};

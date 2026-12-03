// Node test for mina's global speed and virtual time. Run: node snap.src/mina.test.js
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const eve = require("./eve");

// mina.js is a browser script: run it in a sandbox whose global object plays `window`.
const sandbox = {
    eve: eve,
    console: console,
    setTimeout: setTimeout,
    clearTimeout: clearTimeout,
    setInterval: setInterval,
    clearInterval: clearInterval,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, "mina.js"), "utf8"), sandbox, {filename: "mina.js"});
const mina = sandbox.mina;
assert.ok(mina && typeof mina.enableVirtualTime === "function", "mina loads with the virtual time API");

function animate(from, to, dur, values) {
    const now = mina.time();
    return mina(from, to, now, now + dur, mina.time, function (v) {
        values.v = v;
    });
}

function close(actual, expected, message) {
    assert.ok(Math.abs(actual - expected) < 1e-6, message + " (expected " + expected + ", got " + actual + ")");
}

(async () => {
// --- API guards ---------------------------------------------------------------------------------------------
assert.throws(() => mina.setTime(0), /not enabled/, "setTime needs virtual time");
assert.strictEqual(mina.isVirtualTime(), false);
["enableVirtualTime", "disableVirtualTime", "isVirtualTime", "setTime", "advanceTime"].forEach(function (name) {
    assert.strictEqual(mina.isEasing(name), false, name + " is not an easing");
    assert.ok(mina.getEasings().indexOf(name) < 0, name + " is not listed as an easing");
});

// --- Continuity: a real-time timer keeps its remaining time when virtual time starts ---------------------------
let realTimerFired = 0;
mina.setTimeout(() => realTimerFired++, 200);
const T0 = 1000000;
assert.strictEqual(mina.enableVirtualTime({start: T0}), T0, "starts at the requested time");
assert.strictEqual(mina.isVirtualTime(), true);
assert.strictEqual(mina.time(), T0, "mina.time follows the virtual clock");
mina.advanceTime(150);
assert.strictEqual(realTimerFired, 0, "pending timer has not fired after 150 ms");
mina.advanceTime(100);
assert.strictEqual(realTimerFired, 1, "pending timer fired after its remaining time");

// --- Global speed: timers and animations both run faster at speed 2 -----------------------------------------
mina.setSpeed(2);
let fastTimer = 0;
mina.setTimeout(() => fastTimer++, 100);
const fastValues = {};
animate(0, 100, 100, fastValues);
mina.advanceTime(49);
assert.strictEqual(fastTimer, 0, "speed 2: a 100 ms timer has not fired after 49 ms");
mina.advanceTime(1);
assert.strictEqual(fastTimer, 1, "speed 2: a 100 ms timer fires after 50 ms");
close(fastValues.v, 100, "speed 2: a 100 ms animation is done after 50 ms");
mina.setSpeed(1);

// --- Forward stepping: values, finish callback and event fire once -------------------------------------------
let start = mina.time();
const values = {};
const anim = animate(0, 100, 1000, values);
let finishCalls = 0, finishEvents = 0;
anim.then(() => finishCalls++);
eve.on(["snap", "mina", "finish", anim.id], () => finishEvents++);
mina.setTime(start + 250);
close(values.v, 25, "quarter way");
mina.setTime(start + 1000);
close(values.v, 100, "end value");
assert.strictEqual(finishCalls, 1, "finish callback fired");
assert.strictEqual(finishEvents, 1, "snap.mina.finish fired within the same step");
assert.strictEqual(mina.getById(anim.id), null, "finished animation is dropped when not reversible");

// --- A timer that starts an animation: the animation begins at the timer's due time --------------------------
start = mina.time();
const chained = {};
mina.setTimeout(() => animate(0, 100, 200, chained), 300);
mina.setTime(start + 400); // one jump across the timer
close(chained.v, 50, "animation started at 300 ms, half way at 400 ms");

// --- Backward seek rewinds a running animation ---------------------------------------------------------------
start = mina.time();
const back = {};
animate(0, 100, 1000, back);
mina.setTime(start + 800);
close(back.v, 80, "forward to 80%");
mina.setTime(start + 200);
close(back.v, 20, "back to 20%");

// --- Intervals -----------------------------------------------------------------------------------------------
let ticks = 0;
const iv = mina.setInterval(() => ticks++, 100);
mina.advanceTime(1000);
assert.strictEqual(ticks, 10, "100 ms interval ticks 10 times in 1 s");
mina.clearInterval(iv);
mina.advanceTime(500);
assert.strictEqual(ticks, 10, "cleared interval stops");

mina.stopAll();

// --- Reversible: finished animations rewind, callbacks fire once, the latest-started animation wins -----------
mina.enableVirtualTime({reversible: true});
start = mina.time();
const x = {};
let aDone = 0, bDone = 0;
const a = animate(0, 100, 1000, x);
a.then(function () {
    aDone++;
    animate(100, 200, 1000, x).then(() => bDone++);
});
mina.setTime(start + 2000);
close(x.v, 200, "both animations ran to the end");
assert.ok(mina.getById(a.id), "finished animation is kept in reversible mode");
mina.setTime(start + 500);
close(x.v, 50, "back inside A: A's value, B (not started) does not override it");
mina.setTime(start + 1500);
close(x.v, 150, "forward inside B");
mina.setTime(start + 3000);
close(x.v, 200, "forward past B again");
assert.strictEqual(aDone, 1, "A's finish callback fired once");
assert.strictEqual(bDone, 1, "B's finish callback fired once");

mina.enableVirtualTime({reversible: false});
assert.strictEqual(mina.getById(a.id), null, "turning reversible off drops finished animations");
mina.stopAll();

// --- Pause during virtual time -------------------------------------------------------------------------------
start = mina.time();
const p = {};
const pa = animate(0, 100, 1000, p);
mina.setTime(start + 300);
mina.pauseAll();
mina.setTime(start + 800);
close(p.v, 30, "paused animation does not move");
mina.resumeAll();
mina.setTime(start + 1000);
close(p.v, 50, "resumed animation continues from where it paused");
pa.stop();

// --- Parametric time: setTime takes 0..1 over [start + min, start + max], linear outside ---------------------
mina.disableVirtualTime();
assert.throws(() => mina.enableVirtualTime({parametric: {min: 5, max: 5}}), /parametric/, "min and max must differ");
assert.strictEqual(mina.isVirtualTime(), false, "a rejected option leaves virtual time off");
const P0 = 5000000;
close(mina.enableVirtualTime({start: P0, reversible: true, parametric: {min: 1000, max: 3000}}), -0.5,
    "returns the parameter of the start time");
const pv = {};
animate(0, 100, 2000, pv); // runs from P0 to P0 + 2000
close(mina.setTime(0), 0, "setTime returns the parameter");
assert.strictEqual(mina.time(), P0 + 1000, "parameter 0 is start + min");
close(pv.v, 50, "half way through the animation at start + 1000");
mina.setTime(0.25);
assert.strictEqual(mina.time(), P0 + 1500, "parameter 0.25 is a quarter of the way to start + max");
close(pv.v, 75, "value at start + 1500");
mina.setTime(-0.25);
assert.strictEqual(mina.time(), P0 + 500, "negative parameters extrapolate before min");
close(pv.v, 25, "value at start + 500");
close(mina.setTime(1.5), 1.5, "parameters above 1 extrapolate past max");
assert.strictEqual(mina.time(), P0 + 4000);
close(pv.v, 100, "animation finished");
close(mina.advanceTime(-1000), 1, "advanceTime moves in ms and returns the parameter");
assert.strictEqual(mina.time(), P0 + 3000);
mina.setTime(0.5);
close(pv.v, 100, "reversible: finished animation shown at its end value at start + 2000");
mina.setTime(0.2);
close(pv.v, 70, "reversible: rewound to start + 1400");
// re-enabling keeps the clock and start, and applies the options as given
close(mina.enableVirtualTime({reversible: true, parametric: {min: 0, max: 1000}}), 1.4, "new mapping, same clock");
assert.strictEqual(mina.enableVirtualTime({reversible: true}), P0 + 1400, "without parametric, times are ms again");
mina.stopAll();

// --- Hold, settled and idle queries -----------------------------------------------------------------------
mina.enableVirtualTime();
let release;
const held = new Promise((r) => { release = r; });
assert.strictEqual(mina.holdVirtualTime(held), held, "returns the promise");
let settled = false;
mina.whenVirtualTimeSettled().then(() => { settled = true; });
await Promise.resolve();
assert.strictEqual(settled, false, "waits for the held promise");
release();
await new Promise((r) => setTimeout(r, 0));
assert.strictEqual(settled, true, "settles after the held promise");
mina.holdVirtualTime(Promise.reject(new Error("x")));
await mina.whenVirtualTimeSettled(); // rejection counts as settled, must not throw
// idle
assert.strictEqual(mina.isVirtualTimeIdle(), true, "nothing pending");
const idleTimer = mina.setTimeout(() => {}, 100);
assert.strictEqual(mina.isVirtualTimeIdle(), false, "pending timer");
mina.advanceTime(100);
assert.strictEqual(mina.isVirtualTimeIdle(), true, "timer fired");
const ia = animate(0, 1, 500, {});
assert.strictEqual(mina.isVirtualTimeIdle(), false, "running animation");
mina.advanceTime(500);
assert.strictEqual(mina.isVirtualTimeIdle(), true, "animation finished");
mina.disableVirtualTime();
assert.strictEqual(mina.isVirtualTimeIdle(), false, "false outside virtual time");
["holdVirtualTime", "whenVirtualTimeSettled", "isVirtualTimeIdle"].forEach(function (name) {
    assert.strictEqual(mina.isEasing(name), false, name + " is not an easing");
});
mina.enableVirtualTime(); // the next section needs virtual time on

// --- Back to real time: running work continues without a jump ------------------------------------------------
start = mina.time();
const r = {};
const ra = animate(0, 100, 10000, r);
mina.setTime(start + 5000);
mina.disableVirtualTime();
assert.strictEqual(mina.isVirtualTime(), false);
assert.ok(Math.abs(mina.time() - Date.now()) < 5, "mina.time is the real clock again");
const progress = (mina.time() - ra.b) / ra.dur;
assert.ok(Math.abs(progress - 0.5) < 0.01, "animation keeps its progress on the real clock (" + progress + ")");
mina.stopAll();

console.log("mina.test.js: all passed");
})().catch((e) => { console.error(e); process.exit(1); });

-- ZEE DEVICE — DETECTION: document `zee device --list` / `--use <serial>` and the new default in the
-- worker manual (docs/android-device-lab-plan.md).
--
-- The verb grew two things in scripts/zee + POST /api/xell/self/device: `--list` returns every device
-- REGISTERED for the project (serial, transport, live health, which xell holds it), and `--use <serial>`
-- links one by name. And attach's default changed: when the project has phones registered, a bare
-- `zee device` links a PHONE even if zeehive.yml never declared a device block — a human registering a
-- phone in the console is the opt-in. The claim binding's `device.available` carries the same list.
--
-- House rule 8: manual, briefing and CLI move together (test/cxell-cli-drift.test.mjs §e). House rule
-- 9: BY PATH through harness_memory_get/_put, guarded on its own text; a moved anchor raises a NOTICE.
DO $$
DECLARE
  wtxt text;
  wchanged boolean := false;
  old_line text := E'zee device [--detach|--status]                   # attach a MOBILE DEVICE (Android) to build apps on (NOT gated)';
  new_line text := E'zee device [--list|--use <serial>|--detach|--status]   # attach a MOBILE DEVICE (Android) to build apps on; --list DETECTS the phones registered for your project (NOT gated)';
  sec_anchor text := E'  `zee device --detach` gives it back.';
  sec_add text;
BEGIN
  wtxt := harness_memory_get('zee-base', 'cxell-zee-manual.md');
  IF wtxt IS NOT NULL AND wtxt NOT LIKE '%zee device --list%' THEN
    IF position(old_line IN wtxt) > 0 THEN
      wtxt := replace(wtxt, old_line, new_line); wchanged := true;
    ELSE
      RAISE NOTICE 'worker manual: the zee device list line has moved — not rewritten';
    END IF;
    sec_add := $hz$
- **Detect first: `zee device --list`** shows every device REGISTERED for your project — name, serial,
  transport (`usb-shared` = behind a shared adb server, `network` = the phone's own address), its live
  health (`up` means the adb server lists it ready) and which xell holds it. Your claim binding carries
  the same list as `device.available`, so read that before you reach for anything.
- **A registered phone is the default.** When your project has phones registered, a bare `zee device`
  links the first FREE one that is `up` — the manifest need not declare a device at all; a human
  registering a phone in the console (Machines → 📱 devices → ＋ phone) IS the opt-in. `zee device --use
  <serial>` picks a specific one; a declared `device.kind` in zeehive.yml still wins over the default.
- A phone is SHARED: the answer tells you its health, uninstall your app when done, and `zee device
  --detach` hands it back so the next zee can have it. A refusal names WHY — nothing registered, every
  phone held (and by whom), or the one you named missing/held — so you know whether to wait or tend.$hz$;
    IF position(sec_anchor IN wtxt) > 0 THEN
      wtxt := replace(wtxt, sec_anchor, sec_anchor || sec_add); wchanged := true;
    ELSE
      wtxt := wtxt || E'\n\n### `zee device --list` — detect the phones registered for your project\n' || sec_add;
      wchanged := true;
      RAISE NOTICE 'worker manual: the zee device section anchor has moved — the --list text was appended at the end';
    END IF;
    IF wchanged THEN PERFORM harness_memory_put('zee-base', 'cxell-zee-manual.md', wtxt); END IF;
  END IF;
END $$;

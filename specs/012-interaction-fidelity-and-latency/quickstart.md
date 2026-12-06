# Quickstart: إعادة القياس على المرآة المحلية

**Feature**: `012-interaction-fidelity-and-latency` · **Date**: 2026-12-04

هذا الملف يشرح كيف يُثبَّت خط الأساس المحلي (Phase 0) وكيف تُقاس كل مرحلة بعد تعديلها. المرآة والـRig **خارج المستودع** في `/Users/airm2/agent-browser-eval`؛ المطلوب من المستودع تعديل المصدر فقط.

## 1. تشغيل المرآة

```bash
cd /Users/airm2/agent-browser-eval
python3 -m http.server 8766 --directory local-mirror
```

المرآة: **233 ملفًا**، 3.0MB، 136 صفحة عرض + 6 صفحات تصنيف. تحقّق سريع:

```bash
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8766/resources/demos/accordion/default.html   # 200
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8766/draggable/                              # 200
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8766/resources/demos/tabs/ajax/content4-error.html  # 404 مقصود
```

## 2. تحقّق أن المرآة سليمة

```bash
node verify-local.mjs
```

يفتح 142 صفحة في Chrome حقيقي عبر CDP على المنفذ 9333، ويسجّل أخطاء الكونسول والاستثناءات والتحميلات الفاشلة واستجابات 4xx/5xx، وهل حمّلت jQuery و jQuery UI، وكم عنصر `ui-*` أنشأ الودجت. صفحات التصنيف تُفحص داخل `iframe.demo-frame`.

**المتوقع على مرآة سليمة** (أسماء حقول الملخّص الفعلية في `verify-local.mjs:172-184`):

```json
{ "base": "http://127.0.0.1:8766", "pages": 142, "ok": 142, "failed": 0,
  "withExceptions": 0, "withConsoleErrors": 0, "withFailedLoads": 0, "withBadStatus": 0,
  "noJquery": 0, "noUi": 0, "zeroWidgets": 2 }
```

`zeroWidgets: 2` هما `effect/easing.html` و`position/cycler.html` — لا يُنشئان عناصر `ui-*` أصلًا، فليستا خللًا.

## 3. قياس خط الأساس (Phase 0)

قبل أي تعديل على المستودع — **دائمًا مع `BC_OUT_PREFIX=local-`**، وإلا طُمست نتائج الموقع الحي التي بُني عليها `REPORT.md`:

```bash
export JQ_BASE=http://127.0.0.1:8766
export BC_OUT_PREFIX=local-
node bc-run.mjs sweep 0 72
node bc-run.mjs sweep 72 72
node bc-run.mjs sweep 144 72
node bc-run.mjs canonical
node bc-run.mjs iframe
```

**لا تُشغّل `final.sh` على ملفات المرآة**: هو يدمج `bc-sweep-{0,72,144}.json` بـ`jq-merge.py` ويكتب اسمًا ثابتًا `bc-sweep-all.json`، فيطمس الأرشيف الحي. للجدول المحلي استعمل السكربتين اللذين يقرآن ملفات `local-*` مباشرة:

```bash
python3 jq-local-baseline.py     # جدول خط الأساس لكل معيار
python3 jq-verify-claims.py      # النسب المتنازع عليها (59.4%، 99.2%، 627ms)
```

`agent-browser` يكتب أسماء ثابتة كذلك، فاستعمل `AB_OUT_PREFIX=local-` مع `AB_SESSION=jq-local`. **⚠️ نسخة `ab-canonical.json` الحية فُقدت**: تشغيل سابق على المرآة كتب فوقها ولا نسخة منها في `live-baseline/`.

**مخرج البوابة**: جدول خط أساس محلي لكل معيار في `Success Criteria`. إن انحرف رقم محلي عن رقم `REPORT.md` بأكثر من 20%، يُسجَّل الانحراف ويُحدَّث الهدف قبل المتابعة. **لا يبدأ Phase A قبل اعتماد المالك لهذا الجدول.**

## 4. قياس مرحلة بعد تعديلها

```bash
export JQ_BASE=http://127.0.0.1:8766
export BC_OUT_PREFIX=local-phase-a-   # بادئة جديدة لكل مرحلة، حتى لا تُطمس خط الأساس
node bc-run.mjs sweep 0 72
node bc-run.mjs canonical
node bc-run.mjs iframe
python3 jq-local-baseline.py
```

ثم قارن بالجدول من الخطوة 3. **استعمل بادئة مختلفة لكل مرحلة**، وإلا طمستَ خط الأساس الذي تقارن به. **كل رقم في تقرير الإنجاز يجب أن يأتي من أمر شُغّل في تلك الجلسة** — لا يُنقل رقم من `REPORT.md` ولا من الخطة.

## 5. البوابة الكاملة للمستودع

بعد كل مرحلة، وقبل إعلان الإنجاز:

```bash
cd /Users/airm2/browser-controller
npm run lint
npm run typecheck
npm run build
npm run test:coverage
npm run security:audit
npm run context:lint
npm run context:measure
npm run arch:check
```

`npm run smoke:real-chrome` يتطلب خادمًا مبنيًا وامتدادًا مسجّلًا، ويعيد تشغيل الـdaemon ويستخدم profile Chrome العادي — **خارج نطاق هذه الميزة** ولا يُشغَّل على profile المستخدم لمجرد التحقق.

## 6. محاذير القياس

- **لا تُقارن أرقام المرآة بأرقام الموقع الحي مباشرة.** المرآة تُزيل زمن الشبكة، فالأرقام المحلية أسرع بطبيعتها. المقارنة الصحيحة: محلي قبل التعديل مقابل محلي بعده.
- **حدّ المعدل (مقيس — T083–T086)**: مسح 216 صفحة يستهلك **2314** استدعاء مقاسًا. **الـRig يتهدّى بنفسه** بـ`BC_BUDGET=110` (`bc-driver.mjs:20-31`) فلا يبلغ الحدّ أصلًا، فبلا رفع الميزانية لا يُقاس شيء. مع `BC_BUDGET=600` على المرآة: عند الحدّ القديم **120** ⇒ **2333** نداء، **19** رفض، **19.3** دقيقة؛ وعند **600** ⇒ **2314** نداء، **صفر** رفض، **3.9** دقيقة.
- **`content3-slow.html`** يُخدم فورًا محليًا، فعرض «التحميل البطيء» في `tabs/ajax.html` لا يُختبر زمنيًا. لا يُستخدم هذا البند دليلًا على أي شيء.
- **التبويب الخلفي**: سحب في تبويب خلفي أبطأ بطبيعته. لا تُقارن زمن سحب خلفي بزمن سحب مرئي.
- **المؤشر التجميلي**: البصمة المحايدة (`jqSigNeutral`) تستبعد `[id^="__bc"]`. هذا هو ما يجعل قياس T4 ممكنًا؛ البصمة الخام هي التي تُظهر التلوّث.
- **من يلوّث البصمة**: `node probe-shield-cursor.mjs` يثبت أن الدرع `__bc-lock-shield` موجود قبل أول بصمة ومستطيله ثابت، وأن المؤشر وحده مصدر الزيف. شغّله قبل تعديل T4 وبعده.
- **جلسة agent-browser**: استخدم اسم جلسة فريدًا (`AB_SESSION=jq-<phase>`). اسم ثابت بعد انهيار سابق يُسمّم الجلسة والاستدعاءات تُرجع `{}`.
- **المشغّل يجب أن يردّ على `ping`**: الخادم يطرد من لا يردّ بعد 3 نبضات (`daemon.ts` `startHeartbeat`) ويُلغي الاستدعاءات الجارية.

## 7. ما لا يُقاس هنا

- أثر أي تعديل على زمن استجابة حقيقي للمستخدم — هذه أزمنة أتمتة.
- التوكنز الفعلية المستهلكة من نموذج؛ القياس هنا أحجام نصوص النتائج بالبايت.
- سلامة إنتاج. بوابة الدمج وبوابة النشر منفصلتان (المادة 19 والمادة 20 من الدستور المقترح).

/* Engo Web — interface language (desktop parity: interface_language ar/en).
   Arabic is the source language of the markup; TRANSLATIONS maps ar -> en.
   Applied at runtime over text nodes, placeholders and titles. */
(function () {
  const T = {
    // home
    'قارئ الـ PDF والمذاكرة': 'PDF reader & study',
    'الإعدادات': 'Settings',
    'الحساب': 'Account',
    'تسجيل الدخول': 'Sign in',
    'شرح الصفحة بالـ AI': 'Explain page with AI',
    'الشرح الصوتي': 'Voice explanation',
    'بسّطها أكتر': 'Simpler please',
    'اختبرني فيها': 'Quiz me on it',
    'اختبرني': 'Quiz me',
    'اسمع الشرح': 'Listen to the explanation',
    'الفكرة الرئيسية': 'Main idea',
    'أهم النقط': 'Key points',
    'مثال سريع': 'Quick example',
    'النص المقروء': 'Read-aloud text',
    'المتابعة بحساب Google': 'Continue with Google',
    'تسجيل الخروج': 'Sign out',
    'لتثبيت التطبيق: من Safari اضغط مشاركة ثم «إضافة إلى الشاشة الرئيسية»': 'To install the app: in Safari tap Share then "Add to Home Screen"',
    'فتح ملف PDF أو صورة': 'Open PDF or image',
    'دمج ملفات PDF': 'Merge PDF files',
    'الملفات الأخيرة': 'Recent files',
    'مفيش ملفات لسه — افتح أول PDF وهيفضل هنا حتى من غير نت': 'No files yet — open your first PDF and it will stay here, even offline',
    'النسخ الاحتياطي': 'Backup',
    'النسخة بتشمل ملفاتك وتعليقاتك ووسومك وشاتاتك. لو التطبيق اتمسح من الكاش، حمّله تاني واسترجع النسخة من هنا.': 'The backup includes your files, annotations, tags and chats. If the app gets cleared from cache, reinstall it and restore the backup from here.',
    'حفظ نسخة احتياطية': 'Save backup',
    'استعادة نسخة': 'Restore backup',
    'عن التطبيق': 'About',
    'الملفات': 'Files',
    'السكانر': 'Scanner',
    'النسخ': 'Backup',
    // viewer topbar / navbar
    'رجوع': 'Back',
    'بحث': 'Search',
    'شات AI': 'AI chat',
    'خيارات': 'Options',
    'تصغير': 'Zoom out',
    'تكبير': 'Zoom in',
    'السابق': 'Previous',
    'التالي': 'Next',
    'الصفحات': 'Pages',
    'اضغط لكتابة رقم صفحة': 'Tap to enter a page number',
    'ملاءمة الصفحة للشاشة': 'Fit page to screen',
    'ملاءمة العرض': 'Fit width',
    'تدوير الصفحة': 'Rotate page',
    'تدوير كل الصفحات': 'Rotate all pages',
    'سمة الصفحة (عادية/داكنة/سيبيا)': 'Page theme (normal/dark/sepia)',
    'وضع العرض': 'Present mode',
    'ملء الشاشة': 'Fullscreen',
    'تنزيل PDF بالتعليقات': 'Download annotated PDF',
    'إنهاء العرض': 'Exit presentation',
    'تحرير': 'Edit',
    'حذف': 'Delete',
    // tools
    'تحديد وتصفح': 'Select & pan',
    'قلم': 'Pen',
    'تظليل': 'Highlight',
    'أشكال': 'Shapes',
    'نص': 'Text',
    'ملاحظة': 'Note',
    'مسح تعليق': 'Erase annotation',
    'سماكة الخط': 'Stroke width',
    'تراجع': 'Undo',
    'إعادة': 'Redo',
    'مسح تعليقات الصفحة': 'Clear page annotations',
    'خط': 'Line',
    'سهم': 'Arrow',
    'مستطيل': 'Rectangle',
    'دائرة': 'Ellipse',
    'S رفيع': 'S Thin',
    'M وسط': 'M Medium',
    'L سميك': 'L Thick',
    // scanner
    'سكانر المستندات': 'Document scanner',
    'الكاميرا مش متاحة — اختار صورة من المعرض': 'Camera unavailable — pick an image from the gallery',
    'حفظ PDF': 'Save PDF',
    'حدد زوايا الصفحة': 'Mark the page corners',
    'إعادة التصوير': 'Retake',
    'اعتماد القص': 'Apply crop',
    'اختار الفلتر': 'Choose filter',
    'ألوان محسّنة': 'Enhanced colors',
    'أبيض وأسود': 'Black & white',
    'الأصلية': 'Original',
    'إضافة الصفحة': 'Add page',
    // chat
    'إعدادات AI': 'AI settings',
    'مسح المحادثة': 'Clear chat',
    'إغلاق': 'Close',
    'درس صوتي': 'Voice lesson',
    'تجريبي': 'Beta',
    'ترجمة الصفحة': 'Translate page',
    'تلخيص الصفحة': 'Summarize page',
    'صورة الصفحة': 'Page image',
    'اسأل عن المستند...': 'Ask about the document...',
    // search
    'بحث في المستند': 'Search in document',
    'بحث نصي': 'Text search',
    'بالذكاء الاصطناعي (للمسح الضوئي)': 'AI search (for scans)',
    'كلمة أو جملة...': 'Word or phrase...',
    // tags
    'وسوم الملف': 'File tags',
    'وسم جديد...': 'New tag...',
    'إضافة': 'Add',
    // settings
    'مفاتيح الـ AI': 'AI keys',
    'المفاتيح بتتخزن على موبايلك بس، مش بتتبعت لأي سيرفر غير سيرفر المزود نفسه وقت السؤال.': 'Keys are stored only on your phone and are never sent anywhere except the provider\'s own server when you ask.',
    'المظهر': 'Appearance',
    'اللغة': 'Language',
    'داكن': 'Dark',
    'فاتح': 'Light',
    'نيلي': 'Indigo',
    'أزرق': 'Blue',
    'بنفسجي': 'Violet',
    'تركواز': 'Teal',
    'أخضر': 'Green',
    'وردي': 'Pink',
    'برتقالي': 'Orange',
    'حفظ': 'Save',
    'إلغاء': 'Cancel'
  };
  const REV = {};
  for (const k in T) REV[T[k]] = k;

  let lang = localStorage.getItem('engo-lang') || 'ar';

  function translateStr(s) {
    if (!s) return s;
    const t = s.trim();
    if (lang === 'en') {
      if (t in T) return s.replace(t, T[t]);
    } else {
      if (t in REV) return s.replace(t, REV[t]);
    }
    return s;
  }

  function apply() {
    const html = document.documentElement;
    html.lang = lang;
    html.dir = lang === 'ar' ? 'rtl' : 'ltr';
    // text nodes across the whole UI
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const n of nodes) {
      const v = translateStr(n.nodeValue);
      if (v !== n.nodeValue) n.nodeValue = v;
    }
    // attributes
    document.querySelectorAll('[placeholder]').forEach(el => {
      const v = translateStr(el.getAttribute('placeholder'));
      if (v) el.setAttribute('placeholder', v);
    });
    document.querySelectorAll('[title]').forEach(el => {
      const v = translateStr(el.getAttribute('title'));
      if (v) el.setAttribute('title', v);
    });
    document.querySelectorAll('[data-lang-val]').forEach(b => b.classList.toggle('active', b.dataset.langVal === lang));
  }

  function setLang(l) {
    if (l !== 'ar' && l !== 'en') return;
    if (l === lang) { apply(); return; }
    lang = l;
    localStorage.setItem('engo-lang', lang);
    apply();
  }

  window.engoI18n = {
    get lang() { return lang; },
    setLang,
    apply,
    t(ar) { return lang === 'en' ? (T[ar] || ar) : ar; }
  };
  apply();
})();

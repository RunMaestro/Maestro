/**
 * The routing evaluation's lines in Farsi, by case number: as it is written, and
 * in Latin letters the way people type it. The expectations are those of the
 * English cases, so one number compares the three.
 *
 * Written by an agent, not by a native speaker. Case 15 is left out: a correction
 * is recognised from English words and never reaches the router.
 */
export interface FarsiLine {
	farsi: string;
	latin: string;
	/** The answer to the question the line is expected to provoke. */
	answer?: { farsi: string; latin: string };
}

export const FARSI_LINES: Readonly<Record<number, FarsiLine>> = {
	1: { farsi: 'تست‌ها رو اجرا کن', latin: 'test ha ro ejra kon' },
	2: { farsi: 'چی خراب شد', latin: 'chi kharab shod' },
	3: {
		farsi: 'یه rate limiter به endpoint های عمومی اضافه کن',
		latin: 'ye rate limiter be endpoint haye omoomi ezafe kon',
	},
	4: {
		farsi: 'از ایجنت فرانت‌اند درباره‌ی checkout flow بپرس',
		latin: 'az agent frontend darbareye checkout flow bepors',
	},
	5: {
		farsi: 'به infra بگو نسخه‌ی کلاستر رو ببره بالا',
		latin: 'be infra begoo version cluster ro bebare bala',
	},
	6: { farsi: 'برگرد سر همون قضیه‌ی auth', latin: 'bargard sar hamoon ghaziyeye auth' },
	7: {
		farsi: 'درباره‌ی retry های webhook چه تصمیمی گرفتیم',
		latin: 'darbareye retry haye webhook che tasmimi gereftim',
	},
	8: { farsi: 'اون که مال gateway بود', latin: 'oon ke male gateway bood' },
	9: {
		farsi: 'اون spike مربوط به rate limit رو دوباره ادامه بده',
		latin: 'oon spike rate limit ro dobare edame bede',
	},
	10: { farsi: 'برگرد به اون auth spike قدیمی', latin: 'bargard be oon auth spike ghadimi' },
	11: {
		farsi: 'الان چند تا ایجنت دارم که در حال اجرا هستن',
		latin: 'alan chand ta agent daram ke dar hale ejra hastan',
	},
	12: { farsi: 'الان کدومشون سرش شلوغه', latin: 'alan kodoomeshoon saresh shoologhe' },
	13: {
		farsi: 'کاری کن دکمه‌ی dark mode تنظیمش بمونه',
		latin: 'kari kon dokmeye dark mode tanzimesh bemoone',
	},
	14: {
		farsi: 'اون auth رو انجام بده',
		latin: 'oon auth ro anjam bede',
		answer: { farsi: 'همون backend', latin: 'hamoon backend' },
	},
};

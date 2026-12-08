// Known crawler/bot user agents. Bots get exactly the same pages (no cloaking: content is
// identical and robots.txt is unchanged), but the server strips the analytics script from their
// HTML (see src/app.js) so JS-rendering crawlers like Googlebot don't fire GA4 events and
// pollute the numbers. Keep this regex in sync with the client-side backstop in
// public/analytics.js, which covers bots that still end up loading the script.
export const BOT_UA =
  /bot|crawler|spider|crawling|slurp|facebookexternalhit|whatsapp|telegram|discord|linkedinbot|pinterest|headless|phantom|lighthouse|pagespeed|pingdom|uptimerobot|ahrefs|semrush|mj12|dotbot|bytespider|ccbot|omgili|imagesift|petalbot|youbot|diffbot|cohere|duckduckbot|baidu|yandex|sogou|exabot|ia_archiver|screaming frog|sitebulb|embedly/i;

export const isBot = (req) => BOT_UA.test(String(req.headers['user-agent'] || ''));

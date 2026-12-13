'use strict';
// Observe catalog evidence, never infer that Work authored a change or restore
// an English title based on script detection alone.
function localizationObservation(video){
 const title=String(video?.snippet?.title||'');
 const language=String(video?.snippet?.defaultLanguage||'').toLowerCase().split('-')[0];
 const ja=video?.localizations?.ja;
 const observed=video?.amaanaLocalizationObserved===true;
 const localized=ja&&typeof ja.title==='string'&&ja.title.trim()&&typeof ja.description==='string';
 const kana=/[\u3041-\u3096\u30a1-\u30fa]/u.test(title);
 return {jaLocalization:localized?'present':observed?'not_returned':'unknown',
   mainTitleKana:kana,declaredLanguage:['en','ja'].includes(language)?language:'other_or_unknown',
   languageReview:kana&&language==='en',
   attribution:'unverified'};
}
module.exports={localizationObservation};

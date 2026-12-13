'use strict';
const {gamePlaylist}=require('./game-playlist-policy');
const {titles}=require('./game-title-localizations');
function planBilingualGamePlaylist(item){
 if(typeof item?.title!=='string'||typeof item.description!=='string'||item.title.length>150||item.description.length>5000)return null;
 const match=gamePlaylist(item.title);
 const japaneseGame=Object.keys(titles).find(game=>titles[game]===item.title);
 const game=match?.general?match.game:japaneseGame;
 if(!game||!titles[game])return null;
 const sourceLanguage=japaneseGame?'ja':'en';
 const declared=String(item.defaultLanguage||'').toLowerCase();
 if(declared&&declared.split('-')[0]!==sourceLanguage)return null;
 const enDescription=game==='GTA 6'?'Public Grand Theft Auto VI videos from Saevond.':null;
 const jaDescription=game==='GTA 6'?'Saevondのグランド・セフト・オートVIの公開動画。':null;
 const knownDescription=item.description===''||item.description===(sourceLanguage==='en'?enDescription:jaDescription);
 // Copy an explicitly declared source language, or an exact known name/description.
 // Unknown descriptions require the existing translation provider; do not invent or truncate.
 const patch={};
 const exists=lang=>Object.prototype.hasOwnProperty.call(item.localizations||{},lang);
 if(!exists(sourceLanguage)&&(declared||knownDescription))patch[sourceLanguage]={title:item.title,description:item.description};
 const other=sourceLanguage==='en'?'ja':'en';
 if(!exists(other)&&knownDescription)patch[other]={title:other==='ja'?titles[game]:game,description:item.description===''?'':other==='ja'?jaDescription:enDescription};
 if(!Object.keys(patch).length)return null;
 return {game,sourceLanguage,patch};
}
function verifyBilingualReadback(before,actual,plan){
 if(!actual||before.id!==actual.id||before.channelId!==actual.channelId||before.title!==actual.title||before.description!==actual.description||before.privacyStatus!==actual.privacyStatus)return false;
 const expected={...(before.localizations||{}),...plan.patch};
 const got=actual.localizations||{};
 return Object.entries(expected).every(([lang,value])=>got[lang]?.title===value?.title&&got[lang]?.description===value?.description);
}
module.exports={titles,planBilingualGamePlaylist,verifyBilingualReadback};

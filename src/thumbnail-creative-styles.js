'use strict';
// Local source-image art direction, not generative concept art or scene verification.
// Fixed allowlisted recipes only. No external provider, downloads or model calls.
const {gameForTitle}=require('./game-playlist-policy');
const {createHash}=require('node:crypto');
const STYLES=Object.freeze({
 cinematic:{label:'Cinematic realism',filter:'eq=contrast=1.09:brightness=0.012:saturation=1.10',accent:[241,188,85,255]},
 neon:{label:'Neon crime poster',filter:'eq=contrast=1.12:saturation=1.28,colorbalance=rs=.035:bs=.045',accent:[250,91,190,255]},
 thriller:{label:'Crime thriller',filter:'eq=contrast=1.15:saturation=.86,colorbalance=bs=.025',accent:[239,174,65,255]},
 scifi:{label:'Science fiction',filter:'eq=contrast=1.12:saturation=1.03,colorbalance=bs=.045:gs=.018',accent:[100,222,237,255]},
 atmospheric:{label:'Atmospheric survival',filter:'eq=contrast=1.08:saturation=.78:brightness=-.012',accent:[188,205,150,255]},
 anime:{label:'Anime-inspired color grade',filter:'eq=contrast=1.08:saturation=1.25:brightness=.018,unsharp=5:5:.45:5:5:0',accent:[255,152,195,255]},
 esports:{label:'Competitive esports',filter:'eq=contrast=1.13:saturation=1.20,unsharp=5:5:.40:5:5:0',accent:[249,95,77,255]},
 minimal:{label:'Premium minimalist',filter:'eq=contrast=1.05:saturation=.94',accent:[235,235,235,255]},
 cyberpunk:{label:'Cyberpunk color grade',filter:'eq=contrast=1.12:saturation=1.18,colorbalance=rs=.04:bs=.055',accent:[174,119,255,255]},
 painterly:{label:'Painterly color treatment',filter:'eq=contrast=1.04:saturation=1.16:brightness=.015',accent:[255,196,118,255]}
});
const byGame=Object.freeze({
 'GTA 6':['neon','cinematic','thriller'],
 'GTA 5':['thriller','cinematic','neon'],
 'GTA Online':['neon','thriller','esports'],
 'ARC Raiders':['scifi','atmospheric','cinematic'],
 'Apex Legends':['esports','scifi','cyberpunk'],
 'NARAKA: BLADEPOINT':['anime','painterly','cinematic'],
 'Days Gone':['atmospheric','thriller','cinematic']
});
function creativePlan(source={},videoId=''){
 const game=gameForTitle(source.title);
 if(!game||!['public','private'].includes(source.privacyStatus)||!/^[A-Za-z0-9_-]{11}$/.test(videoId))return null;
 const options=(byGame[game]||['cinematic','minimal','esports']).slice();
 const index=createHash('sha256').update(game+'|'+videoId+'|creative-v1').digest().readUInt32BE(0)%options.length;
 return {version:1,game,options,selected:options[index],mode:'source_image_stylization',
 originalConceptArt:false,footageVerified:false,marketPerformanceVerified:false,publicationVerified:false};
}
function styleRecipe(id){
 if(typeof id!=='string'||!Object.prototype.hasOwnProperty.call(STYLES,id))return null;
 return {...STYLES[id],accent:STYLES[id].accent.slice()};
}
module.exports={creativePlan,styleRecipe};

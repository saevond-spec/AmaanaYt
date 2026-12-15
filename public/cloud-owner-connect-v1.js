'use strict';
(function(){
 const form=document.getElementById('cloudConnect'),button=document.getElementById('cloudConnectButton'),status=document.getElementById('cloudConnectStatus');
 if(!form||!button||!status)return;
 let running=false;
 const messages={foreign_origin:'Open the official AmaanaYT connection page directly.',foreign_fetch:'Open the connection page directly in your browser.',invalid_transport:'Secure connection request rejected. Reload the page.',folder_confirmation_required:'Check the dedicated App Folder confirmation box.',invalid_app_key:'Check your Dropbox app key.',session_or_flow_unavailable:'The owner session could not save the authorization request. Reopen the dashboard.'};
 async function connect(event){
  event.preventDefault();
  if(running||!form.reportValidity())return;
  running=true;button.disabled=true;status.textContent='Opening Dropbox authorization…';
  try{
   const key=form.elements.namedItem('key').value.trim(),folder=form.elements.namedItem('folder').checked;
   const response=await fetch('/api/cloud-originals/connect',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',headers:{'Content-Type':'application/json','X-Amaana-Cloud-Connect':'amaana-owner-connect-v1'},body:JSON.stringify({key,folder})});
   if(response.status===401)throw Error('Owner session expired. Sign in through the main AmaanaYT dashboard.');
   const data=await response.json();
   if(!response.ok)throw Error(messages[data.error]||'Connection request failed. Reload and retry.');
   const url=new URL(data.authorizationUrl);
   if(url.origin!=='https://www.dropbox.com'||url.pathname!=='/oauth2/authorize')throw Error('Unexpected authorization destination.');
   window.location.assign(url.href);
  }catch(e){status.textContent=e instanceof Error?e.message:'Connection unavailable.';running=false;button.disabled=false;}
 }
 form.addEventListener('submit',connect);
 button.addEventListener('click',connect);
 button.disabled=false;status.textContent='Ready. Enter your app key and confirm App Folder access.';
})();

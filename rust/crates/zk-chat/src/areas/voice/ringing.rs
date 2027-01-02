//! A phone that rings, or whatever else somebody has
//! (apps/api/src/routes/voice.ts).

use crate::app::App;
use crate::declines::Ringing;
use crate::people::name_of;
use crate::push;
use crate::push::{Button, Notification};
use serde_json::json;
use std::sync::Arc;
use zk_core::db::{Failed, Millis};

const BUTTONS: &[Button] = &[Button { action: "accept-call", title: "Answer" }, Button { action: "decline-call", title: "Decline" }];

/// On all their devices. Nobody waits for it.
pub async fn ring(app: Arc<App>, call: Ringing) {
    if let Err(why) = try_to_ring(&app, call).await {
        log!(Warn, "cannot ring", channelId = call.dm, err = why.to_string());
    }
}

async fn try_to_ring(app: &Arc<App>, call: Ringing) -> Result<(), Failed> {
    let name = name_of(&app.db.connection().await?, call.caller).await?;
    let no = app.declines.of(call, Millis::now());
    let on_iphones = json!({ "kind": "call", "channelId": call.dm, "callerName": name, "declineToken": no });
    let data = json!({ "channelId": call.dm, "callerName": name, "declineToken": no });
    // If they hang up and call again, it takes the place of this one.
    let tag = format!("call-{}", call.dm);
    let what = Notification {
        title: name,
        body: "📞 Calling…".into(),
        url: format!("/channels/@me/{}?autojoin=1", call.dm),
        collapse_id: Some(tag.clone()),
        tag,
        icon: Some("/icon-192.png"),
        kind: Some("call"),
        vibrate: &[300, 150, 300, 150, 300, 150, 300],
        require_interaction: true,
        actions: BUTTONS,
        data: data.as_object().cloned().unwrap_or_default(),
        ..Notification::default()
    };
    push::ring(app.clone(), call.whom, &on_iphones, what).await;
    Ok(())
}

//! Profile pictures, server pictures and banners
//! (apps/api/src/services/spotPictures.ts).
//!
//! Whatever is uploaded is cut to the shape of its spot, from the middle, and
//! made as small as the spot needs: nobody has to prepare a picture first, and
//! everyone who sees it loads little. A GIF keeps moving, as WebP.

use crate::app::App;
use crate::image::{Format, Header};
use crate::media::Made;
use crate::refusal::{Refusal, bad_request, larger, too_often};
use crate::request::Cx;
use crate::store::{DAMAGED, MB, MOST_PIXELS, Sent, Stored};
use std::time::Duration;
use zk_core::id::Id;
use zk_core::limits::Limit;

pub struct Spot {
    name: &'static str,
    pub width: u32,
    pub height: u32,
    /// How wide one that moves gets. Everyone who sees it loads all its frames.
    pub moving: u32,
}

/// Sharp at three pixels to the point on the largest phone, where the largest
/// profile picture has 96 points (in a call), which leaves room.
pub const AVATAR: Spot = Spot { name: "avatar", width: 512, height: 512, moving: 288 };
/// And a banner 440. They have one shape, 16:9, for people and servers. Every
/// app shows all of it.
pub const BANNER: Spot = Spot { name: "banner", width: 1440, height: 810, moving: 960 };

/// In megabytes.
const MOST: u64 = 25;
/// For what is stored as it came: everyone who sees it has to load it.
const MOST_AS_IT_IS: u64 = 8;
const LONGEST_AS_IT_IS: u32 = 4096;

/// One that moves can take a server seconds.
const LIMIT: Limit = Limit { name: "spot-picture", most: 20, within: Duration::from_secs(600) };

impl Cx {
    /// For the picture that was sent.
    pub async fn spot_picture(&self, me: Id, spot: &Spot, what: &str) -> Result<Stored, Refusal> {
        let file = self.form(self.uploads.most.min(MOST) * MB).await?.file()?;
        self.fit(file, spot, what, Some(me)).await
    }
}

impl App {
    /// Fits a picture to its spot, and stores it. `what` is how people know it
    /// ("Avatar"): they get to read why it was refused. `by`: whose it is. What
    /// the server does by itself has no limit.
    pub async fn fit(&self, mut file: Sent, spot: &Spot, what: &str, by: Option<Id>) -> Result<Stored, Refusal> {
        let most = self.uploads.most.min(MOST);
        if file.size > most * MB {
            return Err(larger(&format!("{what} is too large (max {most} MB)")));
        }
        let header = file.header().await?;
        let known = header.and_then(|h| {
            let kind = match h.format {
                Format::Png => "png",
                Format::Jpeg => "jpeg",
                Format::Gif => "gif",
                Format::Webp => "webp",
                Format::Avif | Format::Bmp => return None,
            };
            Some((h, kind))
        });
        let Some((Header { width, height, frames, .. }, mut kind)) = known else {
            return Err(bad_request(&format!("{what} must be a PNG, JPEG, GIF, or WebP image")));
        };
        if u64::from(width) * u64::from(height) > MOST_PIXELS {
            return Err(bad_request(&format!("{what} has too many pixels ({width}×{height}). Try a smaller one.")));
        }
        if let Some(me) = by {
            LIMIT.count(&self.redis, &me.to_string()).await.map_err(too_often)?;
        }

        let by = by.unwrap_or(Id(0));
        match self.media.fit(file.open().await?, spot, frames > 1, by).await {
            Some(Made::Picture(picture)) => {
                file.replace(&picture.data).await?;
                kind = "webp";
            }
            Some(Made::LeftAlone(why)) if why == "can't be read" => {
                return Err(bad_request(DAMAGED));
            }
            Some(Made::LeftAlone(why)) if why == "too long" => {
                return Err(bad_request("That animation is too long. Try a shorter one."));
            }
            // As it came, then: it was packed better than we would, its colours
            // are made for print, or there is no zk-media here.
            _ if file.size > MOST_AS_IT_IS * MB => {
                return Err(larger(&format!("{what} is too large (max {MOST_AS_IT_IS} MB)")));
            }
            _ if width.max(height) > LONGEST_AS_IT_IS => {
                let why = format!("{what} is too large (max {LONGEST_AS_IT_IS} pixels per side; got {width}×{height})");
                return Err(bad_request(&why));
            }
            _ => {}
        }
        // The name is part of the address that everyone gets. The one on the
        // person's own device is nobody's business.
        file.name = format!("{}.{kind}", spot.name);
        file.kind = format!("image/{kind}");
        self.store(file, by).await
    }
}

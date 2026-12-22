//! A sparse RGB sample travels with each existing image decode. Neither the
//! perceptual hash bytes nor the cost of another full resolution pass change.
use image::{DynamicImage, GenericImageView};

pub(crate) fn color_score(image: &DynamicImage) -> u8 {
    if !image.color().has_color() {
        return 0;
    }
    let (w, h) = image.dimensions();
    if w == 0 || h == 0 {
        return 0;
    }
    let mut chromatic = 0;
    let mut opaque = 0;
    for y in 0..16 {
        let sy = (2 * y + 1) * h / 32;
        for x in 0..16 {
            let [r, g, b, a] = image.get_pixel((2 * x + 1) * w / 32, sy).0;
            if a < 128 {
                continue;
            }
            opaque += 1;
            chromatic += i32::from(r.max(g).max(b) - r.min(g).min(b) >= 24);
        }
    }
    (100 * chromatic / opaque.max(1)) as u8
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    #[test]
    fn rgb_storage_is_not_evidence_of_paint() {
        for (px, expected) in [
            ([201, 201, 201], 0),
            ([196, 191, 177], 0),
            ([130, 46, 99], 100),
        ] {
            let im = DynamicImage::ImageRgb8(RgbImage::from_pixel(23, 41, Rgb(px)));
            assert_eq!(color_score(&im), expected);
        }
        assert_eq!(color_score(&DynamicImage::new_luma8(1, 1)), 0);
    }
}

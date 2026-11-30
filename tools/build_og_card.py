"""Build the 1200x630 Idle Ops OG card from the approved composition and the official HD2LAB logo."""
import sys
from PIL import Image, ImageFilter, ImageChops
src, logo_path, out = sys.argv[1:4]
og = Image.open(src).convert("RGB")
scale = 1200 / og.width
og = og.resize((1200, round(og.height * scale)), Image.LANCZOS)
top = 22
og = og.crop((0, top, 1200, top + 630)).convert("RGBA")
logo = Image.open(logo_path).convert("RGBA")
logo = logo.crop((60, 40, 2124, 700))
# generated logo content box in the source composition (x 560-1112, y 60-212)
box = (560 * scale, 60 * scale - top, 1112 * scale, 212 * scale - top)
target_w = (box[2] - box[0]) * 1.07
content_w = (2052 - 130)  # official alpha content width in the cropped logo frame
k = target_w / content_w
logo = logo.resize((round(logo.width * k), round(logo.height * k)), Image.LANCZOS)
cx = (box[0] + box[2]) / 2
cy = (box[1] + box[3]) / 2
x = round(cx - logo.width / 2)
y = round(cy - logo.height / 2)
# Backing: dilated, blurred logo silhouette in the scene's deep violet hides the generated lettering.
alpha = logo.getchannel("A").point(lambda v: 255 if v > 24 else 0)
alpha = alpha.filter(ImageFilter.MaxFilter(15)).filter(ImageFilter.GaussianBlur(9))
alpha = alpha.point(lambda v: min(255, int(v * 0.97)))
backing = Image.new("RGBA", logo.size, (22, 14, 44, 255))
backing.putalpha(alpha)
og.alpha_composite(backing, (x, y))
og.alpha_composite(logo, (x, y))
og = og.convert("RGB")
og.save(out, "JPEG", quality=88, optimize=True, progressive=True, subsampling=2)
print(out, og.size, (x, y, logo.size))

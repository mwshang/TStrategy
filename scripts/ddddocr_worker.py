import base64
import io
import json
import sys
import ddddocr
from PIL import Image

ocr_beta = ddddocr.DdddOcr(show_ad=False, beta=True)
ocr_beta.set_ranges("0123456789")

ocr_std = ddddocr.DdddOcr(show_ad=False, beta=False)
ocr_std.set_ranges("0123456789")

ocr_op = ddddocr.DdddOcr(show_ad=False, beta=True)
ocr_op.set_ranges("+-*/xX")

ocr_full = ddddocr.DdddOcr(show_ad=False, beta=True)
ocr_full.set_ranges("0123456789+-*/=?xX")


def clean_neutral_slot(im: Image.Image, x0: int, x1: int, y1: int):
    sub = im.crop((x0, 0, x1, y1)).convert("RGB")
    w, h = sub.size
    px = sub.load()
    grid = [[0] * w for _ in range(h)]
    cnt = 0
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            sat = max(r, g, b) - min(r, g, b)
            gray = int(0.299 * r + 0.587 * g + 0.114 * b)
            if sat <= 24 and 75 <= gray <= 195:
                grid[y][x] = 1
                cnt += 1

    # 纵向 3px 微断缝修补（修复细干扰线横穿字符留下的裂口）
    for x in range(w):
        for y in range(1, h - 3):
            if grid[y][x] == 0 and grid[y - 1][x] == 1:
                for gap in (1, 2, 3):
                    if grid[y + gap][x] == 1:
                        for k in range(gap):
                            grid[y + k][x] = 1
                        break

    pad = 14
    out = Image.new("RGB", (w + pad * 2, h + pad * 2), (255, 255, 255))
    opx = out.load()
    for y in range(h):
        for x in range(w):
            if grid[y][x]:
                opx[x + pad, y + pad] = (0, 0, 0)
    buf = io.BytesIO()
    out.save(buf, format="PNG")
    return buf.getvalue(), grid, w, h, cnt


def detect_op_geometry(grid, w: int, h: int):
    max_vert = 0
    for x in range(w):
        run = 0
        for y in range(h):
            if grid[y][x]:
                run += 1
                if run > max_vert:
                    max_vert = run
            else:
                run = 0

    max_horiz = 0
    for y in range(h):
        run = 0
        for x in range(w):
            if grid[y][x]:
                run += 1
                if run > max_horiz:
                    max_horiz = run
            else:
                run = 0

    if max_vert >= 15 and max_horiz >= 12:
        return "+"
    if max_horiz >= 12 and max_vert <= 7:
        return "-"
    return None


def recognize_digit(slot_bytes: bytes) -> str:
    d1 = "".join(ch for ch in ocr_beta.classification(slot_bytes) if ch.isdigit())
    if len(d1) == 1:
        return d1
    d2 = "".join(ch for ch in ocr_std.classification(slot_bytes) if ch.isdigit())
    if len(d2) == 1:
        return d2
    return d1 or d2


def recognize_image_base64(image_b64: str) -> str:
    raw_bytes = base64.b64decode(image_b64)
    im = Image.open(io.BytesIO(raw_bytes))
    w, h = im.size
    if w >= 140 and h >= 45:
        y1 = int(h * 0.68)
        left_bytes, _, _, _, left_cnt = clean_neutral_slot(im, 0, int(w * 0.21), y1)
        op_bytes, op_grid, op_w, op_h, _ = clean_neutral_slot(im, int(w * 0.22), int(w * 0.41), y1)
        right_bytes, _, _, _, right_cnt = clean_neutral_slot(im, int(w * 0.42), int(w * 0.61), y1)
        if left_cnt >= 25 and right_cnt >= 25:
            left_num = recognize_digit(left_bytes)
            right_num = recognize_digit(right_bytes)
            if left_num and right_num:
                op = detect_op_geometry(op_grid, op_w, op_h)
                if not op:
                    raw_op = ocr_op.classification(op_bytes).strip()
                    op = raw_op[0] if raw_op else "+"
                return f"{left_num} {op} {right_num}"

    return ocr_full.classification(raw_bytes).strip()


def main():
    # 通知父进程模型已加载就绪
    sys.stdout.write(json.dumps({"ready": True}) + "\n")
    sys.stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            raw_text = recognize_image_base64(req.get("imageBase64", ""))
            sys.stdout.write(json.dumps({"ok": True, "rawText": raw_text}) + "\n")
        except Exception as exc:
            sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()

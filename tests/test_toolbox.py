"""本地工具箱核心逻辑单元测试（覆盖文件、图片、PDF、视频与字幕、编码修复与哈希校验）。"""
import hashlib
from pathlib import Path
import sys
import tempfile
import unittest
from unittest import mock
import zipfile
import zlib

from PIL import Image, features
import pymupdf

PROJECT_DIR = Path(__file__).resolve().parent.parent
if str(PROJECT_DIR) not in sys.path:
    sys.path.insert(0, str(PROJECT_DIR))

import tools_files
import tools_image
import tools_pdf
import tools_video


class TestToolsFiles(unittest.TestCase):
    """路径安全、文件名清洗、去重生成与批量重命名（含异常回滚）。"""

    def test_is_within_blocks_prefix_sibling_bypass(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'out'
            sibling = Path(tmp) / 'out_evil' / 'a.txt'
            inside = root / 'sub' / 'a.txt'
            root.mkdir()
            sibling.parent.mkdir()
            self.assertTrue(tools_files.is_within(inside, root))
            self.assertFalse(tools_files.is_within(sibling, root))

    def test_safe_filename_sanitizes_illegal_chars_and_windows_reserved(self):
        self.assertEqual(tools_files.safe_filename('a<b>c:d/e\\f|g?h*i'), 'a_b_c_d_e_f_g_h_i')
        self.assertEqual(tools_files.safe_filename('...'), 'file')
        self.assertEqual(tools_files.safe_filename('CON'), '_CON')
        self.assertEqual(tools_files.safe_filename('nul.txt'), '_nul.txt')
        self.assertEqual(tools_files.safe_filename('com1'), '_com1')
        self.assertEqual(tools_files.safe_filename('normal_name'), 'normal_name')

    def test_clean_stem_only_strips_toolbox_upload_prefix(self):
        self.assertEqual(tools_files.clean_stem('__tb_1a2b3c4d_我的报告.pdf'), '我的报告')
        self.assertEqual(tools_files.clean_stem('__tb_nothexzz_报告.pdf'), '__tb_nothexzz_报告')
        self.assertEqual(tools_files.clean_stem('普通文件.mp4'), '普通文件')

    def test_unique_path_increments_suffix(self):
        with tempfile.TemporaryDirectory() as tmp:
            p1 = tools_files.unique_path(tmp, 'demo', '.txt')
            self.assertEqual(p1.name, 'demo.txt')
            p1.write_text('1', encoding='utf-8')
            p2 = tools_files.unique_path(tmp, 'demo', 'txt')
            self.assertEqual(p2.name, 'demo_2.txt')

    def test_preview_batch_rename_caps_pad_digits_and_detects_conflicts(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'a.txt').write_text('a', encoding='utf-8')
            (Path(tmp) / 'b.txt').write_text('b', encoding='utf-8')

            # pad_digits 极大值应被截断为 12 位
            res = tools_files.preview_batch_rename(tmp, numbering=True, start_num=1, pad_digits=9999)
            self.assertEqual(res['items'][0]['new_name'], 'a_000000000001.txt')

            # 全部替换为同一名称时应标出冲突
            conflict_res = tools_files.preview_batch_rename(tmp, find_text='a', replace_text='b')
            self.assertEqual(conflict_res['conflicts'], 1)

    def test_execute_batch_rename_two_phase_swap_and_rollback(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / 'a.txt').write_text('AAA', encoding='utf-8')
            (base / 'b.txt').write_text('BBB', encoding='utf-8')

            # 互换文件名（a <-> b）依靠两阶段临时名应一次成功
            res = tools_files.execute_batch_rename(tmp, [
                {'old_name': 'a.txt', 'new_name': 'b.txt', 'changed': True, 'conflict': False},
                {'old_name': 'b.txt', 'new_name': 'a.txt', 'changed': True, 'conflict': False},
            ])
            self.assertEqual(res['renamed'], 2)
            self.assertEqual((base / 'a.txt').read_text(encoding='utf-8'), 'BBB')
            self.assertEqual((base / 'b.txt').read_text(encoding='utf-8'), 'AAA')

            # 跨目录越界必须被拦截
            with self.assertRaises(ValueError):
                tools_files.execute_batch_rename(tmp, [
                    {'old_name': 'a.txt', 'new_name': '../escape.txt', 'changed': True, 'conflict': False},
                ])

            # 目标已存在（与未参与重命名的 c.txt 冲突）时应自动回滚，不能残留临时名
            (base / 'c.txt').write_text('CCC', encoding='utf-8')
            with self.assertRaises(ValueError):
                tools_files.execute_batch_rename(tmp, [
                    {'old_name': 'a.txt', 'new_name': 'x.txt', 'changed': True, 'conflict': False},
                    {'old_name': 'b.txt', 'new_name': 'c.txt', 'changed': True, 'conflict': False},
                ])
            self.assertEqual((base / 'a.txt').read_text(encoding='utf-8'), 'BBB')
            self.assertEqual((base / 'b.txt').read_text(encoding='utf-8'), 'AAA')
            self.assertFalse((base / 'x.txt').exists())
            self.assertEqual(sorted(p.name for p in base.iterdir()), ['a.txt', 'b.txt', 'c.txt'])

    def test_preview_batch_rename_ext_case(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'Photo.JPG').write_text('x', encoding='utf-8')
            res_low = tools_files.preview_batch_rename(tmp, ext_case='lower')
            self.assertEqual(res_low['items'][0]['new_name'], 'Photo.jpg')
            res_up = tools_files.preview_batch_rename(tmp, ext_case='upper')
            self.assertEqual(res_up['items'][0]['new_name'], 'Photo.JPG')

    def test_preview_batch_rename_detects_conflict_with_unselected_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            (Path(tmp) / 'pic.jpg').write_text('a', encoding='utf-8')
            (Path(tmp) / 'pic.png').write_text('b', encoding='utf-8')
            res = tools_files.preview_batch_rename(tmp, ext_filter='.jpg', new_ext='.png')
            self.assertEqual(res['conflicts'], 1)
            self.assertTrue(res['items'][0]['conflict'])

    def test_fix_zip_encoding_restores_gbk_chinese_and_sanitizes_zip_slip(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '中文目录'
            base.mkdir()
            src_zip = base / '乱码包.zip'
            out_dir = base / '输出'

            # 模拟旧版 Windows 打包：以 GB18030 原始字节写入文件名且 flag_bits 不置 UTF-8 (0x800)
            gbk_name_bytes = '文档目录/测试中文.txt'.encode('gb18030')

            class RawZipInfo(zipfile.ZipInfo):
                def _encodeFilenameFlags(self):
                    return gbk_name_bytes, 0

            with zipfile.ZipFile(src_zip, 'w') as zf:
                zi1 = RawZipInfo('placeholder.txt')
                zf.writestr(zi1, '你好，世界！'.encode('utf-8'))
                zi2 = zipfile.ZipInfo('../越界文件.txt')
                zf.writestr(zi2, b'safe')

            res = tools_files.fix_zip_encoding(str(src_zip), source_encoding='auto', out_dir=out_dir)
            self.assertGreaterEqual(res['fixed'], 1)
            fixed_zip = Path(res['path'])
            self.assertTrue(fixed_zip.exists())
            with zipfile.ZipFile(fixed_zip, 'r') as zf:
                names = zf.namelist()
                self.assertIn('文档目录/测试中文.txt', names)
                self.assertIn('越界文件.txt', names)
                self.assertFalse(any('..' in n for n in names))
                self.assertEqual(zf.read('文档目录/测试中文.txt').decode('utf-8'), '你好，世界！')

            # 非 ZIP 文件应抛出 ValueError
            bad_file = base / 'not_zip.txt'
            bad_file.write_text('hello', encoding='utf-8')
            with self.assertRaises(ValueError):
                tools_files.fix_zip_encoding(str(bad_file), out_dir=out_dir)

            # 非法源编码名应抛出友好 ValueError 而非 LookupError
            with self.assertRaises(ValueError):
                tools_files.fix_zip_encoding(str(src_zip), source_encoding='not_a_real_enc', out_dir=out_dir)

    def test_fix_text_encoding_gbk_to_utf8_bom_and_errors(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '中文路径'
            base.mkdir()
            csv_path = base / '报表.csv'
            content = '姓名,城市\n张三,北京\n李四,上海\n'
            csv_path.write_bytes(content.encode('gb18030'))

            res = tools_files.fix_text_encoding(str(csv_path), source_encoding='auto',
                                                target_encoding='utf-8-sig', out_dir=base)
            self.assertEqual(res['detected_encoding'], 'gb18030')
            out_bytes = Path(res['path']).read_bytes()
            self.assertTrue(out_bytes.startswith(b'\xef\xbb\xbf'))
            self.assertEqual(out_bytes.decode('utf-8-sig'), content)

            with self.assertRaises(ValueError):
                tools_files.fix_text_encoding(str(csv_path), target_encoding='invalid-enc', out_dir=base)

            # 二进制文件与无法解码的未知编码字节流不得静默回退 latin1 制造乱码，必须抛 ValueError
            bin_path = base / 'binary.dat'
            bin_path.write_bytes(b'MZ\x90\x00\x03\x00\x00\x00binary')
            with self.assertRaises(ValueError):
                tools_files.fix_text_encoding(str(bin_path), source_encoding='auto', out_dir=base)

            undecodable = base / 'bad_bytes.txt'
            # 构造同时非法于 UTF-8 / GB18030 / Big5 / Shift_JIS 的孤立高位字节序列
            undecodable.write_bytes(b'\x80\xff\xfe\x81\xff')
            with self.assertRaises(ValueError):
                tools_files.fix_text_encoding(str(undecodable), source_encoding='auto', out_dir=base)

    def test_calc_file_hash_normal_and_empty_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '哈希测试'
            base.mkdir()
            f1 = base / '样本文件.bin'
            payload = '本地工具箱校验测试 123456'.encode('utf-8')
            f1.write_bytes(payload)
            res = tools_files.calc_file_hash(str(f1))
            self.assertEqual(res['md5'], hashlib.md5(payload).hexdigest())
            self.assertEqual(res['sha1'], hashlib.sha1(payload).hexdigest())
            self.assertEqual(res['sha256'], hashlib.sha256(payload).hexdigest())
            self.assertEqual(res['crc32'], f'{zlib.crc32(payload) & 0xffffffff:08x}')

            # 空文件边界
            f0 = base / 'empty.dat'
            f0.write_bytes(b'')
            res0 = tools_files.calc_file_hash(str(f0))
            self.assertEqual(res0['size_bytes'], 0)
            self.assertEqual(res0['md5'], hashlib.md5(b'').hexdigest())
            self.assertEqual(res0['crc32'], '00000000')


class TestToolsImage(unittest.TestCase):
    """图片工坊：透明通道+保留EXIF转JPG回归测试、AVIF支持、旋转翻转、长图分割。"""

    def test_rgba_with_exif_to_jpg_when_keep_exif_does_not_crash(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '中文图库'
            base.mkdir()
            png_path = base / '透明带EXIF.png'
            img = Image.new('RGBA', (40, 30), (255, 0, 0, 128))
            exif = Image.Exif()
            exif[0x010F] = 'TestCamera'
            img.save(png_path, format='PNG', exif=exif.tobytes())

            # strip_exif=False 且 RGBA -> JPG 之前会绕过白底转换报错，现应成功并输出 RGB JPEG
            res = tools_image.process_convert_compress(
                [str(png_path)], target_fmt='jpg', quality=85, strip_exif=False, out_dir=base
            )
            out_path = Path(res['files'][0]['path'])
            self.assertTrue(out_path.exists())
            with Image.open(out_path) as out_img:
                self.assertEqual(out_img.format, 'JPEG')
                self.assertEqual(out_img.mode, 'RGB')

    def test_avif_roundtrip_if_supported(self):
        if not features.check('avif'):
            self.skipTest('当前 Pillow 未启用 AVIF')
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            src = base / 'sample.png'
            Image.new('RGB', (32, 24), (10, 120, 220)).save(src)
            res = tools_image.process_convert_compress([str(src)], target_fmt='avif', out_dir=base)
            avif_path = Path(res['files'][0]['path'])
            self.assertEqual(avif_path.suffix.lower(), '.avif')
            # 再把 AVIF 转回 PNG
            res2 = tools_image.process_convert_compress([str(avif_path)], target_fmt='png', out_dir=base)
            self.assertTrue(Path(res2['files'][0]['path']).exists())

    def test_heic_read_and_ffmpeg_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '苹果相册'
            base.mkdir()
            heic_path = base / '照片样本.heic'

            # 1. 若安装了 pillow-heif，实测真实 HEIC 编码 -> 读取转 JPG 闭环
            has_heif = False
            try:
                import pillow_heif
                pillow_heif.register_heif_opener()
                has_heif = True
            except Exception:
                pass

            if has_heif:
                Image.new('RGB', (48, 36), (220, 80, 40)).save(heic_path, format='HEIF', quality=80)
                res = tools_image.process_convert_compress([str(heic_path)], target_fmt='keep', out_dir=base)
                jpg_out = Path(res['files'][0]['path'])
                self.assertEqual(jpg_out.suffix.lower(), '.jpg')
                with Image.open(jpg_out) as im:
                    self.assertEqual(im.size, (48, 36))

            # 2. 模拟 Pillow 无法直接打开 HEIC 时自动回退 _decode_via_ffmpeg
            fake_heic = base / '回退测试.heic'
            fake_heic.write_bytes(b'fake_heic')
            fallback_img = Image.new('RGB', (32, 32), (10, 200, 100))
            with mock.patch.object(tools_image.Image, 'open', side_effect=OSError('cannot identify')), \
                 mock.patch.object(tools_image, '_decode_via_ffmpeg', return_value=fallback_img) as fb_mock:
                opened = tools_image._open_oriented(fake_heic)
                self.assertEqual(opened.size, (32, 32))
                fb_mock.assert_called_once()

    def test_rotate_flip_and_split_image(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '图片目录'
            base.mkdir()
            src = base / '长图测试.png'
            Image.new('RGB', (60, 120), (30, 144, 255)).save(src)

            # 旋转 90° 后宽高应互换
            rot = tools_image.rotate_flip_images([str(src)], op='cw90', out_dir=base)
            self.assertEqual(rot['files'][0]['width'], 120)
            self.assertEqual(rot['files'][0]['height'], 60)

            # 空列表报错
            with self.assertRaises(ValueError):
                tools_image.rotate_flip_images([], op='cw90', out_dir=base)

            # 竖向按份数切分 3 份
            sp1 = tools_image.split_image(str(src), mode='vertical', parts=3, out_dir=base)
            self.assertEqual(sp1['count'], 3)
            self.assertTrue(Path(sp1['zip_path']).exists())

            # 按单段最大高度切分（120 / 50 -> 3 张）
            sp2 = tools_image.split_image(str(src), mode='vertical', max_piece_height=50, out_dir=base)
            self.assertEqual(sp2['count'], 3)

            # 九宫格切图（3x3 -> 9 张）
            sp3 = tools_image.split_image(str(src), mode='grid', rows=3, cols=3, out_dir=base)
            self.assertEqual(sp3['count'], 9)

            # 单段高度 >= 原图高度应报错
            with self.assertRaises(ValueError):
                tools_image.split_image(str(src), mode='vertical', max_piece_height=200, out_dir=base)

    def test_stitch_canvas_validation(self):
        with self.assertRaises(ValueError):
            tools_image._validate_canvas_size(100, 70000, 'jpg')
        with self.assertRaises(ValueError):
            tools_image._validate_canvas_size(20000, 20000, 'png')
        with self.assertRaises(ValueError):
            tools_image._validate_canvas_size(100, 100, 'exe')


class TestToolsPdf(unittest.TestCase):
    """PDF 页码解析表达式边界与 AES-256 加密/解锁。"""

    def test_parse_pages_ranges_order_dedup_and_bounds(self):
        self.assertEqual(tools_pdf.parse_pages('', 5), [0, 1, 2, 3, 4])
        self.assertEqual(tools_pdf.parse_pages('1-3，5, 2, 10-12', 6), [0, 1, 2, 4])
        # 支持倒序区间
        self.assertEqual(tools_pdf.parse_pages('4-2', 5), [3, 2, 1])
        # 非法字符应给出友好中文报错
        with self.assertRaises(ValueError) as ctx:
            tools_pdf.parse_pages('1-a', 5)
        self.assertIn('页码', str(ctx.exception))

    def test_protect_and_unlock_pdf(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '文档测试'
            base.mkdir()
            src = base / '合同样本.pdf'
            doc = pymupdf.open()
            page = doc.new_page()
            page.insert_text((72, 72), 'Hello Local Toolbox')
            doc.save(src)
            doc.close()

            # 两个密码均空应报错
            with self.assertRaises(ValueError):
                tools_pdf.protect_pdf(str(src), user_pw='', owner_pw='', out_dir=base)

            # 设置打开密码加密
            enc = tools_pdf.protect_pdf(str(src), user_pw='secret123', allow_print=False, allow_copy=False, out_dir=base)
            enc_path = enc['path']
            info = tools_pdf.pdf_info(enc_path)
            self.assertTrue(info['needs_pass'])
            self.assertTrue(info['is_encrypted'])

            # 加密 PDF 送入合并/编辑/压缩应给出友好中文提示
            with self.assertRaises(ValueError) as ctx:
                tools_pdf.merge_pdfs([str(src), enc_path], out_dir=base)
            self.assertIn('解锁', str(ctx.exception))
            with self.assertRaises(ValueError) as ctx2:
                tools_pdf.edit_pages(enc_path, action='rotate', pages_expr='1', out_dir=base)
            self.assertIn('解锁', str(ctx2.exception))
            with self.assertRaises(ValueError) as ctx3:
                tools_pdf.compress_pdf(enc_path, out_dir=base)
            self.assertIn('解锁', str(ctx3.exception))

            # 旋转页码无有效匹配时应报错
            with self.assertRaises(ValueError):
                tools_pdf.edit_pages(str(src), action='rotate', pages_expr='99', out_dir=base)

            # 错误密码解锁失败
            with self.assertRaises(ValueError):
                tools_pdf.unlock_pdf(enc_path, password='wrong', out_dir=base)

            # 正确密码解锁成功
            dec = tools_pdf.unlock_pdf(enc_path, password='secret123', out_dir=base)
            dec_info = tools_pdf.pdf_info(dec['path'])
            self.assertFalse(dec_info['needs_pass'])
            self.assertFalse(dec_info['is_encrypted'])
            self.assertEqual(dec_info['pages'], 1)

    def test_images_to_pdf_transparent_png_has_white_background(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            trans_png = base / '透明图.png'
            Image.new('RGBA', (80, 80), (0, 0, 0, 0)).save(trans_png)
            res = tools_pdf.images_to_pdf([str(trans_png)], out_dir=base)
            with pymupdf.open(res['path']) as doc:
                pix = doc[0].get_pixmap(dpi=72)
                r, g, b = pix.pixel(40, 40)[:3]
                self.assertGreaterEqual(min(r, g, b), 245)


class TestToolsVideo(unittest.TestCase):
    """时间解析、视频任务并发上限、旋转指令构建与字幕互转。"""

    def test_time_to_seconds_formats(self):
        self.assertEqual(tools_video._time_to_seconds(''), 0.0)
        self.assertEqual(tools_video._time_to_seconds('45'), 45.0)
        self.assertEqual(tools_video._time_to_seconds('01:30'), 90.0)
        self.assertEqual(tools_video._time_to_seconds('01:02:03.5'), 3723.5)
        self.assertEqual(tools_video._time_to_seconds('bad'), 0.0)

    def test_video_task_manager_queues_and_cancels_cleanly(self):
        mgr = tools_video.VideoTaskManager()
        mgr._tasks['existing'] = {'id': 'existing', 'status': 'running', 'started_at': 0}
        mgr._worker_alive = True
        fake_info = {
            'duration': 8.0, 'can_remux_video': True, 'can_remux_audio': True,
            'audio_codec': 'aac', 'size_bytes': 2048,
        }
        with tempfile.TemporaryDirectory() as tmp:
            cn_dir = Path(tmp) / '中文视频目录'
            cn_dir.mkdir()
            src = cn_dir / '测试片段.mp4'
            src.write_bytes(b'00')
            with mock.patch.object(tools_video, 'ffmpeg_bins', return_value=('ffmpeg', 'ffprobe')), \
                 mock.patch.object(tools_video, 'probe_video', return_value=fake_info):
                t1 = mgr.start(str(src), 'compat', {'output_dir': str(cn_dir)})
                t2 = mgr.start(str(src), 'compat', {'output_dir': str(cn_dir)})
                self.assertEqual(t1['status'], 'queued')
                self.assertEqual(t1['queue_pos'], 1)
                self.assertEqual(t2['status'], 'queued')
                self.assertEqual(t2['queue_pos'], 2)

                # 取消排第 1 位的任务后，第 2 位应自动递补为第 1 位
                self.assertTrue(mgr.cancel(t1['id']))
                self.assertEqual(mgr.get(t1['id'])['status'], 'cancelled')
                self.assertEqual(mgr.get(t2['id'])['queue_pos'], 1)

                # 超出队列上限应给出友好报错
                mgr.MAX_QUEUE = 1
                with self.assertRaises(RuntimeError) as ctx:
                    mgr.start(str(src), 'compat', {'output_dir': str(cn_dir)})
                self.assertIn('上限', str(ctx.exception))

    def test_video_rotate_command_and_merge_validation(self):
        mgr = tools_video.VideoTaskManager()
        fake_info = {
            'duration': 10.0, 'can_remux_video': True, 'can_remux_audio': True,
            'audio_codec': 'aac', 'size_bytes': 1024,
        }
        with mock.patch.object(tools_video, 'has_nvenc', return_value=False):
            cmd, out_path, desc, dur = mgr._build_command(
                'ffmpeg', Path('demo.mp4'), fake_info, 'rotate',
                {'rotate_op': 'cw90', 'use_nvenc': False}, Path(tempfile.gettempdir())
            )
            self.assertIn('transpose=1,format=yuv420p', cmd)
            self.assertIn('顺时针90°', desc)
            self.assertEqual(dur, 10.0)

        with self.assertRaises(ValueError):
            mgr.start_merge(['only_one.mp4'])

    def test_subtitle_roundtrip_srt_vtt_ass_with_gbk(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '字幕测试'
            base.mkdir()
            srt_path = base / '示例字幕.srt'
            srt_content = (
                '1\n00:00:01,200 --> 00:00:03,500\n你好，本地工具箱\n第二行字幕\n\n'
                '2\n00:00:04,000 --> 00:00:06,250\n测试完成\n'
            )
            # 用 GB18030 写入以测试自动编码识别
            srt_path.write_bytes(srt_content.encode('gb18030'))

            vtt = tools_video.convert_subtitle(str(srt_path), target_fmt='vtt', out_dir=base)
            self.assertEqual(vtt['cues'], 2)
            self.assertEqual(vtt['detected_encoding'], 'gb18030')
            vtt_txt = Path(vtt['path']).read_text(encoding='utf-8')
            self.assertTrue(vtt_txt.startswith('WEBVTT'))
            self.assertIn('00:00:01.200 --> 00:00:03.500', vtt_txt)

            ass = tools_video.convert_subtitle(vtt['path'], target_fmt='ass', out_dir=base)
            self.assertEqual(ass['cues'], 2)
            ass_txt = Path(ass['path']).read_text(encoding='utf-8')
            self.assertIn('Dialogue: 0,0:00:01.20,0:00:03.50,Default,,0,0,0,,你好，本地工具箱\\N第二行字幕', ass_txt)

            back_srt = tools_video.convert_subtitle(ass['path'], target_fmt='srt', out_dir=base)
            self.assertEqual(back_srt['cues'], 2)
            back_txt = Path(back_srt['path']).read_text(encoding='utf-8')
            self.assertIn('你好，本地工具箱\n第二行字幕', back_txt)

            # 空字幕文件应报错
            empty_sub = base / 'empty.srt'
            empty_sub.write_text('', encoding='utf-8')
            with self.assertRaises(ValueError):
                tools_video.convert_subtitle(str(empty_sub), target_fmt='vtt', out_dir=base)

            # 空行含空格的 SRT 与 UTF-16 BOM 字幕均应正确分块解析
            sp_sub = base / 'space_blank.srt'
            sp_sub.write_text(
                '1\n00:00:01,000 --> 00:00:02,000\n第一句\n \n2\n00:00:03,000 --> 00:00:04,000\n第二句\n',
                encoding='utf-8',
            )
            sp_res = tools_video.convert_subtitle(str(sp_sub), target_fmt='vtt', out_dir=base)
            self.assertEqual(sp_res['cues'], 2)

            u16_sub = base / 'utf16.srt'
            u16_sub.write_bytes('1\n00:00:01,000 --> 00:00:02,000\n你好世界\n'.encode('utf-16'))
            u16_res = tools_video.convert_subtitle(str(u16_sub), target_fmt='vtt', out_dir=base)
            self.assertEqual(u16_res['cues'], 1)
            self.assertEqual(u16_res['detected_encoding'], 'utf-16')

    def test_export_video_frames_interval_exceeds_duration_does_not_crash(self):
        ffmpeg, _ = tools_video.ffmpeg_bins()
        if not ffmpeg:
            self.skipTest('未安装 FFmpeg')
        import subprocess
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            clip = base / '短片.mp4'
            subprocess.run(
                [ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
                 '-f', 'lavfi', '-i', 'testsrc=duration=1:size=160x120:rate=25',
                 '-c:v', 'libx264', '-pix_fmt', 'yuv420p', str(clip)],
                check=True,
            )
            res = tools_video.export_video_frames(str(clip), mode='interval', interval=5.0, fmt='jpg', out_dir=base)
            self.assertGreaterEqual(res['count'], 1)
            self.assertTrue(Path(res['path']).exists())


class TestServerAndTray(unittest.TestCase):
    """系统托盘图标生成与本地 HTTP 服务 Host / Token 安全拦截验证。"""

    def test_tray_icon_gdi_creation(self):
        import tray
        hicon = tray._make_toolbox_icon()
        self.assertTrue(bool(hicon))
        tray.user32.DestroyIcon(hicon)

    def test_server_host_get_token_and_post_whitelist_defense_in_depth(self):
        import json
        import threading
        from urllib.error import HTTPError
        from urllib.parse import quote
        from urllib.request import ProxyHandler, Request, build_opener
        import server
        urlopen = build_opener(ProxyHandler({})).open

        httpd, port = server.create_server(18700)
        tok = httpd.api_token
        t = threading.Thread(target=httpd.serve_forever, daemon=True)
        t.start()
        log_patcher = mock.patch.object(server, 'log')
        log_patcher.start()
        try:
            # 1. /api/health 仅返回基础存活布尔值，不暴露本机路径
            with urlopen(f'http://127.0.0.1:{port}/api/health', timeout=3) as resp:
                data = json.loads(resp.read().decode('utf-8'))
                self.assertEqual(data, {'ok': True})

            # 2. 伪造 Host 头应被 403 拦截（防 DNS Rebinding）
            bad_host_req = Request(f'http://127.0.0.1:{port}/api/health', headers={'Host': 'evil.example.com'})
            with self.assertRaises(HTTPError) as ctx1:
                urlopen(bad_host_req, timeout=3)
            self.assertEqual(ctx1.exception.code, 403)

            # 3. GET /api/* 未携带 Token 一律 403 拦截；携带 Header 或 Query Token 正常放行
            for sub in ('/api/env', '/api/preview?path=x', '/api/download?path=x', '/api/video/thumb?path=x', '/api/video/task/1'):
                with self.assertRaises(HTTPError) as ctx_g:
                    urlopen(f'http://127.0.0.1:{port}{sub}', timeout=3)
                self.assertEqual(ctx_g.exception.code, 403)

            env_req = Request(f'http://127.0.0.1:{port}/api/env', headers={'X-Toolbox-Token': tok})
            with urlopen(env_req, timeout=3) as resp_env:
                env_data = json.loads(resp_env.read().decode('utf-8'))
                self.assertIn('output_dir', env_data)

            # 4. 缺少 X-Toolbox-Token 的 POST 请求应被 403 拦截（防 CSRF）
            no_tok_req = Request(
                f'http://127.0.0.1:{port}/api/rename/preview',
                data=b'{}',
                headers={'Content-Type': 'application/json'},
                method='POST',
            )
            with self.assertRaises(HTTPError) as ctx2:
                urlopen(no_tok_req, timeout=3)
            self.assertEqual(ctx2.exception.code, 403)

            # 5. 携带合法 Token，但传入未经白名单授权的文件或文件夹路径 -> 必须被 403 拦截
            with tempfile.TemporaryDirectory() as tmp:
                secret_dir = Path(tmp) / '未授权中文目录'
                secret_dir.mkdir()
                secret_file = secret_dir / '机密.txt'
                secret_file.write_text('hello', encoding='utf-8')

                def post_json(api_path, payload):
                    req = Request(
                        f'http://127.0.0.1:{port}{api_path}',
                        data=json.dumps(payload).encode('utf-8'),
                        headers={'Content-Type': 'application/json', 'X-Toolbox-Token': tok},
                        method='POST',
                    )
                    return urlopen(req, timeout=3)

                with self.assertRaises(HTTPError) as ctx_f:
                    post_json('/api/file/hash', {'path': str(secret_file)})
                self.assertEqual(ctx_f.exception.code, 403)

                with self.assertRaises(HTTPError) as ctx_d:
                    post_json('/api/rename/preview', {'folder': str(secret_dir)})
                self.assertEqual(ctx_d.exception.code, 403)

                # 模拟经系统弹窗授权加入白名单后，GET 预览（带 query token）与 POST 处理均正常放行
                httpd.allowed_paths.add(str(secret_file.resolve()).lower())
                httpd.allowed_folders.add(str(secret_dir.resolve()).lower())

                with post_json('/api/file/hash', {'path': str(secret_file)}) as ok_f:
                    self.assertEqual(ok_f.status, 200)
                with post_json('/api/rename/preview', {'folder': str(secret_dir)}) as ok_d:
                    self.assertEqual(ok_d.status, 200)
                with urlopen(
                    f'http://127.0.0.1:{port}/api/preview?path={quote(str(secret_file))}&token={tok}',
                    timeout=3,
                ) as ok_prev:
                    self.assertEqual(ok_prev.read(), b'hello')

            # 6. /api/upload 流式上传（中文文件名、自动通过白名单计算哈希、超限 413 拦截）与未预期异常脱敏验证
            uploaded_temp = None
            try:
                payload_bytes = '流式上传中文内容测试 12345'.encode('utf-8')
                up_req = Request(
                    f"http://127.0.0.1:{port}/api/upload?name={quote('测试上传文档.txt')}",
                    data=payload_bytes,
                    headers={'X-Toolbox-Token': tok, 'Content-Length': str(len(payload_bytes))},
                    method='POST',
                )
                with urlopen(up_req, timeout=3) as up_resp:
                    up_data = json.loads(up_resp.read().decode('utf-8'))
                uploaded_temp = Path(up_data['path'])
                self.assertTrue(uploaded_temp.exists())
                self.assertEqual(up_data['name'], '测试上传文档.txt')

                # 上传目录内的文件无需额外 pick-files 即可直接通过白名单计算哈希
                hash_req = Request(
                    f'http://127.0.0.1:{port}/api/file/hash',
                    data=json.dumps({'path': str(uploaded_temp)}).encode('utf-8'),
                    headers={'Content-Type': 'application/json', 'X-Toolbox-Token': tok},
                    method='POST',
                )
                with urlopen(hash_req, timeout=3) as h_resp:
                    h_data = json.loads(h_resp.read().decode('utf-8'))
                self.assertEqual(h_data['md5'], hashlib.md5(payload_bytes).hexdigest())

                # 超出 4GB 上限的 Content-Length 应立即返回 413
                huge_req = Request(
                    f'http://127.0.0.1:{port}/api/upload?name=huge.bin',
                    data=b'x',
                    headers={'X-Toolbox-Token': tok, 'Content-Length': str(server.MAX_UPLOAD_BYTES + 10)},
                    method='POST',
                )
                with self.assertRaises(HTTPError) as ctx_413:
                    urlopen(huge_req, timeout=3)
                self.assertEqual(ctx_413.exception.code, 413)

                # 模拟内部抛出未预期 KeyError（含敏感路径），前端只能收到 500 通用脱敏提示（静音测试日志避免污染真实 DeskKit_error.log）
                with mock.patch.object(server, 'log'), \
                     mock.patch.object(server, 'calc_file_hash', side_effect=KeyError(r'C:\Users\secret_internal_key')):
                    err_req = Request(
                        f'http://127.0.0.1:{port}/api/file/hash',
                        data=json.dumps({'path': str(uploaded_temp)}).encode('utf-8'),
                        headers={'Content-Type': 'application/json', 'X-Toolbox-Token': tok},
                        method='POST',
                    )
                    with self.assertRaises(HTTPError) as ctx_500:
                        urlopen(err_req, timeout=3)
                    self.assertEqual(ctx_500.exception.code, 500)
                    err_body = ctx_500.exception.read().decode('utf-8')
                    self.assertNotIn('secret_internal_key', err_body)
            finally:
                if uploaded_temp is not None:
                    uploaded_temp.unlink(missing_ok=True)
        finally:
            log_patcher.stop()
            httpd.shutdown()
            httpd.server_close()

    def test_audit_fixes_gif_guard_queue_collision_pdf_space_pw_big5_sjis_and_http_keepalive(self):
        """覆盖深度体检修复项：GIF内存保护、视频排队防覆盖误删、PDF空格密码与零散文件、Big5/日文识别、细长图拼图及HTTP长连接防粘包。"""
        import http.client
        import json
        import threading
        import server

        # 1. 视频转 GIF：未填结束时间强制补齐 -t 6.000s，超 30s 报错，开始时间超总时长报错
        mgr = tools_video.VideoTaskManager()
        long_info = {
            'duration': 1800.0, 'can_remux_video': True, 'can_remux_audio': True,
            'audio_codec': 'aac', 'size_bytes': 10_000_000,
        }
        with tempfile.TemporaryDirectory() as tmp:
            out_dir = Path(tmp) / '视频输出'
            out_dir.mkdir()
            cmd_gif, _, desc_gif, est_gif = mgr._build_command(
                'ffmpeg', Path('半小时长片.mp4'), long_info, 'gif', {}, out_dir,
            )
            self.assertIn('-t', cmd_gif)
            t_idx = cmd_gif.index('-t')
            self.assertEqual(cmd_gif[t_idx + 1], '6.000')
            self.assertEqual(est_gif, 6.0)

            with self.assertRaises(ValueError):
                mgr._build_command('ffmpeg', Path('半小时长片.mp4'), long_info, 'gif', {'start': '0', 'end': '45'}, out_dir)
            with self.assertRaises(ValueError):
                mgr._build_command('ffmpeg', Path('半小时长片.mp4'), long_info, 'gif', {'start': '1900'}, out_dir)

            # 2. 视频排队原子输出名防碰撞覆盖 & 取消排队任务绝不误删磁盘已有成品
            mgr2 = tools_video.VideoTaskManager()
            mgr2._tasks['busy'] = {'id': 'busy', 'status': 'running', 'started_at': 0}
            mgr2._worker_alive = True
            src_v = out_dir / '样片.mp4'
            src_v.write_bytes(b'00')
            existing_done = out_dir / '样片_兼容.mp4'
            existing_done.write_bytes(b'finished_video_data')

            with mock.patch.object(tools_video, 'ffmpeg_bins', return_value=('ffmpeg', 'ffprobe')), \
                 mock.patch.object(tools_video, 'probe_video', return_value=long_info):
                q1 = mgr2.start(str(src_v), 'compat', {'output_dir': str(out_dir)})
                q2 = mgr2.start(str(src_v), 'compat', {'output_dir': str(out_dir)})
                q3 = mgr2.start(str(src_v), 'compat', {'output_dir': str(out_dir)})
                self.assertEqual(
                    [q1['output_name'], q2['output_name'], q3['output_name']],
                    ['样片_兼容_2.mp4', '样片_兼容_3.mp4', '样片_兼容_4.mp4'],
                )
                # 取消 q1 后，已有成品与其余文件完好无损，且释放出的 _2 名称可被后续新任务复用
                mgr2.cancel(q1['id'])
                self.assertEqual(existing_done.read_bytes(), b'finished_video_data')
                q4 = mgr2.start(str(src_v), 'compat', {'output_dir': str(out_dir)})
                self.assertEqual(q4['output_name'], '样片_兼容_2.mp4')

                # 60fps 视频重编码合并保留 fps=60
                info_60 = dict(long_info, width=1920, height=1080, fps=60.0, video_codec='h264')
                with mock.patch.object(tools_video, 'probe_video', return_value=info_60), \
                     mock.patch.object(tools_video, 'has_nvenc', return_value=False):
                    m_task = mgr2.start_merge([str(src_v), str(src_v)], {'reencode': True, 'output_dir': str(out_dir)})
                    queued_cmd = [it[1] for it in mgr2._queue if it[0] == m_task['id']][0]
                    fc_str = queued_cmd[queued_cmd.index('-filter_complex') + 1]
                    self.assertIn('fps=60', fc_str)

        # 3. PDF 首尾带空格密码原样加密与解锁 + 拆分/转多图/切图零散文件污染
        with tempfile.TemporaryDirectory() as tmp:
            p_dir = Path(tmp) / 'PDF整洁测试'
            p_dir.mkdir()
            src_pdf = p_dir / '三页文档.pdf'
            doc = pymupdf.open()
            for i in range(3):
                pg = doc.new_page()
                pg.insert_text((72, 72), f'Page {i + 1}')
            doc.save(src_pdf)
            doc.close()

            out_sub = p_dir / 'out'
            enc = tools_pdf.protect_pdf(str(src_pdf), user_pw='  space pw  ', out_dir=out_sub)
            with self.assertRaises(ValueError):
                tools_pdf.unlock_pdf(enc['path'], password='space pw', out_dir=out_sub)
            dec = tools_pdf.unlock_pdf(enc['path'], password='  space pw  ', out_dir=out_sub)
            self.assertEqual(tools_pdf.pdf_info(dec['path'])['pages'], 3)

            split_out = p_dir / 'split_clean'
            sp_res = tools_pdf.edit_pages(str(src_pdf), action='split_all', out_dir=split_out)
            self.assertEqual([f.name for f in split_out.iterdir()], [Path(sp_res['path']).name])
            with zipfile.ZipFile(sp_res['path']) as zf:
                self.assertEqual(len(zf.namelist()), 3)

            img_out = p_dir / 'img_clean'
            pi_res = tools_pdf.pdf_to_images(str(src_pdf), fmt='png', out_dir=img_out)
            self.assertEqual([f.name for f in img_out.iterdir()], [Path(pi_res['path']).name])
            with zipfile.ZipFile(pi_res['path']) as zf:
                self.assertEqual(len(zf.namelist()), 3)

            # 切图零散文件污染 + 超宽细长条图片拼图防 0 像素崩溃
            grid_out = p_dir / 'grid_clean'
            tall_img = p_dir / 'tall.png'
            Image.new('RGB', (90, 90), (20, 40, 80)).save(tall_img)
            g_res = tools_image.split_image(str(tall_img), mode='grid', rows=3, cols=3, out_dir=grid_out)
            self.assertEqual([f.name for f in grid_out.iterdir()], [Path(g_res['zip_path']).name])

            thin = p_dir / 'thin.png'
            small = p_dir / 'small.png'
            Image.new('RGB', (1000, 1), (255, 0, 0)).save(thin)
            Image.new('RGB', (50, 50), (0, 255, 0)).save(small)
            for st_mode in ('vertical', 'horizontal', 'grid'):
                st_res = tools_image.stitch_images([str(thin), str(small)], mode=st_mode, out_dir=p_dir)
                self.assertGreaterEqual(st_res['width'], 1)
                self.assertGreaterEqual(st_res['height'], 1)

        # 4. 繁体 Big5 / 日文 Shift_JIS 乱码自动识别 + 下载目录迁移 + 含逗号文件定位
        with tempfile.TemporaryDirectory() as tmp:
            enc_dir = Path(tmp) / '多语种测试'
            enc_dir.mkdir()
            big5_txt = '繁體中文測試檔案，臺灣年度財務報告與資料彙整說明\n'
            big5_file = enc_dir / 'big5_doc.txt'
            big5_file.write_bytes(big5_txt.encode('big5'))
            r_b5 = tools_files.fix_text_encoding(str(big5_file), source_encoding='auto', target_encoding='utf-8', out_dir=enc_dir)
            self.assertEqual(r_b5['detected_encoding'], 'big5')
            self.assertEqual(Path(r_b5['path']).read_text(encoding='utf-8'), big5_txt)

            sjis_txt = '日本語のテキストファイルです。文字化けテスト確認と修正。\n'
            sjis_file = enc_dir / 'sjis_doc.txt'
            sjis_file.write_bytes(sjis_txt.encode('shift_jis'))
            r_sj = tools_files.fix_text_encoding(str(sjis_file), source_encoding='auto', target_encoding='utf-8', out_dir=enc_dir)
            self.assertEqual(r_sj['detected_encoding'], 'shift_jis')
            self.assertEqual(Path(r_sj['path']).read_text(encoding='utf-8'), sjis_txt)

            # 含英文逗号输出文件定位
            comma_out = enc_dir / '报表,2026,终版.pdf'
            comma_out.write_bytes(b'%PDF')
            with mock.patch.object(tools_files, 'OUTPUT_DIR', enc_dir), \
                 mock.patch.object(tools_files, '_select_file_via_shell', return_value=True) as sh_sel:
                tools_files.open_in_explorer(str(comma_out))
                sh_sel.assert_called_once_with(comma_out.resolve())

        # 5. 路径脱敏正则（含空格目录与正斜杠）、只读目录日志回退与 HTTP/1.1 错误断连防粘包
        san1 = server._sanitize_error_msg(r'无法打开 C:\Program Files\My App\secret file.docx: 权限不足')
        self.assertNotIn('Program Files', san1)
        self.assertNotIn('secret file', san1)
        self.assertIn('<本地路径>', san1)

        san2 = server._sanitize_error_msg('Read failed at D:/My Workspace/Private Folder/data.csv!')
        self.assertNotIn('My Workspace', san2)
        self.assertNotIn('Private Folder', san2)

        with mock.patch.object(server, 'APP_DIR', Path('Z:\\__nonexistent_ro_dir__')):
            fb_log = server._resolve_log_path()
            self.assertEqual(fb_log.parent, Path(tempfile.gettempdir()))

        # 点文件名保留、Big5 字幕识别、上传名防二次解码、视频队列异常复位与 concat 保护
        self.assertEqual(tools_files.safe_filename('.env'), '.env')
        self.assertEqual(tools_files.safe_filename('.gitignore'), '.gitignore')
        self.assertEqual(tools_files.safe_filename('..'), 'file')
        b5_sub = '1\n00:00:01,000 --> 00:00:03,000\n這是繁體中文字幕測試，請確認臺灣地區顯示正常\n'
        dec_sub, dec_enc = tools_video._decode_text_bytes(b5_sub.encode('big5'))
        self.assertEqual(dec_enc, 'big5')
        self.assertIn('繁體中文字幕', dec_sub)

        mgr_rec = tools_video.VideoTaskManager()
        mgr_rec._tasks['t1'] = {'id': 't1', 'status': 'running', 'cancelled': False, 'cleanup_paths': ['C:\\tmp\\concat_1.txt']}
        self.assertIn('C:\\tmp\\concat_1.txt', mgr_rec.active_input_paths())
        mgr_rec._worker_alive = True
        with mock.patch.object(mgr_rec, '_run_task', side_effect=PermissionError('locked')):
            mgr_rec._worker_loop(('t1', [], Path('x.mp4'), 1.0, None))
        self.assertFalse(mgr_rec._worker_alive)
        self.assertEqual(mgr_rec._tasks['t1']['status'], 'error')

        httpd2, port2 = server.create_server(18730)
        tok2 = httpd2.api_token
        t2 = threading.Thread(target=httpd2.serve_forever, daemon=True)
        t2.start()
        try:
            conn = http.client.HTTPConnection('127.0.0.1', port2, timeout=3)
            try:
                conn.request('POST', '/api/rename/preview', body=b'{"x": 123}', headers={'Content-Type': 'application/json'})
                resp403 = conn.getresponse()
                resp403.read()
                self.assertEqual(resp403.status, 403)
                self.assertEqual(resp403.getheader('Connection'), 'close')
            finally:
                conn.close()

            # 上传文件名含 %41 不应被二次 URL 解码成 A
            c_up = http.client.HTTPConnection('127.0.0.1', port2, timeout=3)
            up_pct_path = None
            try:
                c_up.request(
                    'POST', '/api/upload?name=50%2541%20discount.png',
                    body=b'pngbytes',
                    headers={'X-Toolbox-Token': tok2, 'Content-Length': '8'},
                )
                up_pct_res = json.loads(c_up.getresponse().read().decode('utf-8'))
                up_pct_path = Path(up_pct_res['path'])
                self.assertEqual(up_pct_res['name'], '50%41 discount.png')
            finally:
                c_up.close()
                if up_pct_path is not None:
                    up_pct_path.unlink(missing_ok=True)

            # 6. /api/cleanup-uploads：清理闲置临时上传副本，但保护正在后台队列中的输入文件
            tools_files.ensure_dirs()
            idle_up = tools_files.UPLOAD_DIR / '__tb_deadbeef_idle.mp4'
            busy_up = tools_files.UPLOAD_DIR / '__tb_deadbeef_busy.mp4'
            idle_up.write_bytes(b'111')
            busy_up.write_bytes(b'222')
            try:
                with mock.patch.object(server.video_tasks, 'active_input_paths', return_value={str(busy_up.resolve())}):
                    c2 = http.client.HTTPConnection('127.0.0.1', port2, timeout=3)
                    try:
                        c2.request(
                            'POST', '/api/cleanup-uploads',
                            body=json.dumps({'paths': [str(idle_up), str(busy_up)]}).encode('utf-8'),
                            headers={'Content-Type': 'application/json', 'X-Toolbox-Token': tok2},
                        )
                        r_clean = json.loads(c2.getresponse().read().decode('utf-8'))
                        self.assertEqual(r_clean['removed'], 1)
                        self.assertFalse(idle_up.exists())
                        self.assertTrue(busy_up.exists())
                    finally:
                        c2.close()
            finally:
                idle_up.unlink(missing_ok=True)
                busy_up.unlink(missing_ok=True)
        finally:
            httpd2.shutdown()
            httpd2.server_close()

    def test_video_thumb_seek_and_frontend_smart_trim_elements(self):
        """验证视频定点抽帧接口（正常秒数/负值钳制/非法参数回退/未授权拦截）与前端新增结构完整性。"""
        import subprocess
        import threading
        from urllib.error import HTTPError
        from urllib.parse import quote
        from urllib.request import ProxyHandler, Request, build_opener
        import server
        urlopen = build_opener(ProxyHandler({})).open

        # 1. 前端关键元素与无内联事件检查（符合 CSP）
        html = (Path(__file__).resolve().parent.parent / 'web' / 'index.html').read_text(encoding='utf-8')
        js = (Path(__file__).resolve().parent.parent / 'web' / 'app.js').read_text(encoding='utf-8')
        for eid in ('smart-drop', 'btn-smart-pick', 'btn-smart-paste', 'smart-hint',
                    'vtrim-video', 'vtrim-fallback', 'vtrim-range-start', 'vtrim-range-end',
                    'btn-vtrim-set-start', 'btn-vtrim-play-seg', 'btn-vtrim-set-end'):
            self.assertIn(f'id="{eid}"', html)
        self.assertNotIn('onclick=', html)
        self.assertIn('data-tact="strip-md"', html)
        self.assertIn('smartRouteEntries', js)
        self.assertIn('smartRouteText', js)
        self.assertIn('syncTrimStudio', js)
        self.assertIn('stripMarkdownText', js)

        # 2. /api/video/thumb?at=... 真实 FFmpeg 定点抽帧与参数边界
        ffmpeg, _ = tools_video.ffmpeg_bins()
        if not ffmpeg:
            self.skipTest('未安装 ffmpeg，跳过定点抽帧实测')

        with tempfile.TemporaryDirectory() as tmp:
            v_dir = Path(tmp) / '视频测试中文目录'
            v_dir.mkdir()
            clip = v_dir / '样片.mp4'
            subprocess.run(
                [ffmpeg, '-y', '-hide_banner', '-loglevel', 'error',
                 '-f', 'lavfi', '-i', 'color=c=blue:s=320x240:d=3',
                 '-c:v', 'libx264', '-pix_fmt', 'yuv420p', str(clip)],
                check=True,
            )

            httpd, port = server.create_server(18760)
            tok = httpd.api_token
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                # 未授权路径必须返回 404
                with self.assertRaises(HTTPError) as ctx_unauth:
                    urlopen(
                        f'http://127.0.0.1:{port}/api/video/thumb?path={quote(str(clip))}&at=1.5&token={tok}',
                        timeout=5,
                    )
                self.assertEqual(ctx_unauth.exception.code, 404)

                # 授权后：正常秒数、负数秒数、非法字符串、超长秒数（回退首帧）均应稳定返回 JPEG
                httpd.allowed_paths.add(str(clip.resolve()).lower())
                for at_q in ('1.5', '-5', 'bad_num', '999'):
                    req = Request(
                        f'http://127.0.0.1:{port}/api/video/thumb?path={quote(str(clip))}&at={quote(at_q)}&token={tok}'
                    )
                    with urlopen(req, timeout=8) as resp:
                        self.assertEqual(resp.status, 200)
                        self.assertEqual(resp.getheader('Content-Type'), 'image/jpeg')
                        jpg = resp.read()
                        self.assertTrue(jpg.startswith(b'\xff\xd8'))
            finally:
                httpd.shutdown()
                httpd.server_close()


        # 3. 验证打开导出文件夹时的窗口选择与 64 位 Win32 前台激活签名（防止仅在任务栏闪烁不置前）
        self.assertEqual(
            tools_files._pick_explorer_target([(10, '文档')], [(10, '文档'), (20, '工具箱输出')], '工具箱输出'),
            20,
        )
        self.assertEqual(
            tools_files._pick_explorer_target([(10, '工具箱输出'), (30, '下载')], [(10, '工具箱输出'), (30, '下载')], '工具箱输出'),
            10,
        )
        self.assertIsNone(tools_files._pick_explorer_target([(10, '下载')], [(10, '下载')], '工具箱输出'))
        # 实测 64 位 HWND_TOPMOST(-1)/HWND_NOTOPMOST(-2) 与 AttachThreadInput 类型绑定无溢出异常
        u32_real, k32_real, _cb = tools_files._win_explorer_api()
        self.assertIsInstance(tools_files._list_explorer_windows(), list)
        with mock.patch.object(u32_real, 'PeekMessageW', return_value=0), \
             mock.patch.object(u32_real, 'GetForegroundWindow', side_effect=[999, 999]), \
             mock.patch.object(u32_real, 'GetWindowThreadProcessId', side_effect=[1234, 2345]), \
             mock.patch.object(k32_real, 'GetCurrentThreadId', return_value=5678), \
             mock.patch.object(u32_real, 'AttachThreadInput', return_value=1), \
             mock.patch.object(u32_real, 'IsIconic', return_value=1), \
             mock.patch.object(u32_real, 'ShowWindowAsync', return_value=1) as sw_mock, \
             mock.patch.object(u32_real, 'SetWindowPos', return_value=1) as swp_mock, \
             mock.patch.object(u32_real, 'BringWindowToTop', return_value=1), \
             mock.patch.object(u32_real, 'SetForegroundWindow', return_value=1), \
             mock.patch.object(u32_real, 'SwitchToThisWindow') as swt_mock, \
             mock.patch.object(tools_files.time, 'sleep'), \
             mock.patch.object(tools_files, '_win_explorer_api', return_value=(u32_real, k32_real, _cb)):
            self.assertTrue(tools_files._activate_window_to_front(4321))
            sw_mock.assert_called_once_with(4321, 9)  # 最小化窗口必须先 SW_RESTORE
            self.assertEqual(swp_mock.call_count, 2)
            swt_mock.assert_called_once_with(4321, True)

    def test_lan_share_ip_filtering_token_auth_streaming_and_frontend(self):
        """验证局域网手机快传：虚拟网卡过滤、强口令隔离、流式上传下载(含Range)、双向文字与前端 CSP 结构。"""
        import http.client
        import json
        from urllib.error import HTTPError
        from urllib.parse import quote
        from urllib.request import ProxyHandler, Request, build_opener
        import lan_share
        urlopen = build_opener(ProxyHandler({})).open

        # 1. 前端文件存在性与 CSP 无内联事件验证
        root = Path(__file__).resolve().parent.parent
        share_html = (root / 'web' / 'share.html').read_text(encoding='utf-8')
        share_js = (root / 'web' / 'share.js').read_text(encoding='utf-8')
        index_html = (root / 'web' / 'index.html').read_text(encoding='utf-8')
        self.assertNotIn('onclick=', share_html)
        self.assertNotIn('onclick=', index_html)
        self.assertIn('id="panel-share"', index_html)
        self.assertIn('id="btn-share-fw"', index_html)
        self.assertIn('legacyCopy', share_js)

        # 2. ipconfig 解析与虚拟/代理/TUN 网卡过滤（代理网卡即使劫持默认路由也不得排在真实 WLAN 前面）
        sample_ipconfig = (
            '未知适配器 PopCat:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 172.18.0.1\n'
            '   默认网关. . . . . . . . . . . . . : 172.18.0.2\n'
            '以太网适配器 VMware Network Adapter VMnet8:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 192.168.136.1\n'
            '以太网适配器 以太网 2:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 192.168.56.1\n'
            '无线局域网适配器 WLAN:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 10.110.172.9\n'
            '   默认网关. . . . . . . . . . . . . : 10.110.172.1\n'
            '未知适配器 Clash:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 198.18.0.1\n'
            '以太网适配器 vEthernet (WSL):\n'
            '   IPv4 地址 . . . . . . . . . . . . : 172.25.16.1\n'
        )
        parsed = lan_share._parse_ipconfig_adapters(sample_ipconfig)
        ips_only = [ip for _ad, ip, _gw in parsed]
        self.assertIn('10.110.172.9', ips_only)
        self.assertNotIn('198.18.0.1', ips_only)  # 198.18 代理网段必须过滤

        fake_run = mock.Mock(returncode=0, stdout=sample_ipconfig)
        with mock.patch.object(lan_share, '_default_route_ip', return_value='172.18.0.1'), \
             mock.patch.object(lan_share.subprocess, 'run', return_value=fake_run), \
             mock.patch.object(lan_share.socket, 'getaddrinfo', return_value=[]):
            cands = lan_share.list_lan_ips()
            self.assertEqual(cands[0]['ip'], '10.110.172.9')
            self.assertTrue(cands[0]['primary'])
            self.assertFalse(cands[0]['virtual'])
            popcat_entry = [x for x in cands if x['ip'] == '172.18.0.1'][0]
            self.assertTrue(popcat_entry['virtual'])
            vbox_entry = [x for x in cands if x['ip'] == '192.168.56.1'][0]
            self.assertTrue(vbox_entry['virtual'])

        # 2b. Windows 移动热点 (192.168.137.1) 启用时应自动排在校园网 10.x 之前，且状态轮询应自动切过去
        hotspot_ipconfig = (
            '无线局域网适配器 本地连接* 10:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 192.168.137.1\n'
            '无线局域网适配器 WLAN:\n'
            '   IPv4 地址 . . . . . . . . . . . . : 10.110.172.9\n'
            '   默认网关. . . . . . . . . . . . . : 10.110.172.1\n'
        )
        with mock.patch.object(lan_share, '_default_route_ip', return_value='10.110.172.9'), \
             mock.patch.object(lan_share.subprocess, 'run', return_value=mock.Mock(returncode=0, stdout=hotspot_ipconfig)), \
             mock.patch.object(lan_share.socket, 'getaddrinfo', return_value=[]):
            hs_cands = lan_share.list_lan_ips()
            self.assertEqual(hs_cands[0]['ip'], '192.168.137.1')
            self.assertIn('Windows 移动热点', hs_cands[0]['label'])

        # 2c. 先选校园网开启，再启用移动热点时自动切换到热点 IP；手动选择后保留直至 auto_ip=True
        auto_mgr = lan_share.LanShareManager(timeout_seconds=300)
        campus_list = [{'ip': '10.110.172.9', 'adapter': 'WLAN', 'virtual': False, 'primary': True, 'label': '10.x'}]
        hotspot_list = [
            {'ip': '192.168.137.1', 'adapter': '本地连接* 10', 'virtual': False, 'primary': True, 'label': '192.168.137.1'},
            {'ip': '10.110.172.9', 'adapter': 'WLAN', 'virtual': False, 'primary': False, 'label': '10.x'},
        ]
        try:
            with mock.patch.object(lan_share, 'list_lan_ips', return_value=campus_list):
                st0 = auto_mgr.start(preferred_ip='10.110.172.9', port_start=18790)
                self.assertEqual(st0['selected_ip'], '10.110.172.9')
            with mock.patch.object(lan_share, 'list_lan_ips', return_value=hotspot_list):
                st1 = auto_mgr.status(refresh_ips=True)
                self.assertEqual(st1['selected_ip'], '192.168.137.1')
                st2 = auto_mgr.select_ip('10.110.172.9')
                self.assertEqual(st2['selected_ip'], '10.110.172.9')
                st3 = auto_mgr.status(refresh_ips=True)
                self.assertEqual(st3['selected_ip'], '10.110.172.9')
                st4 = auto_mgr.status(refresh_ips=True, auto_ip=True)
                self.assertEqual(st4['selected_ip'], '192.168.137.1')
        finally:
            auto_mgr.stop()

        # 2d. firewall_rule_exists 需同时校验程序规则与端口规则
        exe_str = str(Path(sys.executable).resolve())
        with mock.patch.object(
            lan_share.subprocess, 'run',
            side_effect=[
                mock.Mock(returncode=0, stdout=f'规则名称: DeskKit-LAN-Share\n程序: {exe_str}'),
                mock.Mock(returncode=1, stdout='No rules match'),
            ],
        ):
            self.assertFalse(lan_share.firewall_rule_exists())
        with mock.patch.object(
            lan_share.subprocess, 'run',
            side_effect=[
                mock.Mock(returncode=0, stdout=f'规则名称: DeskKit-LAN-Share\n程序: {exe_str}'),
                mock.Mock(returncode=0, stdout='规则名称: DeskKit-LAN-Share-Port'),
            ],
        ):
            self.assertTrue(lan_share.firewall_rule_exists())

        sample_fw_profiles = (
            'Private Profile Settings:\n'
            'State                                 ON\n'
            'Firewall Policy                       BlockInbound,AllowOutbound\n\n'
            'Public Profile Settings:\n'
            'State                                 ON\n'
            'Firewall Policy                       BlockInboundAlways,AllowOutbound\n'
        )
        self.assertEqual(lan_share.blocked_all_profiles(sample_fw_profiles), ['Public'])
        cn_fw_bytes = (
            '专用配置文件 设置:\n状态 启用\n防火墙策略 BlockInbound,AllowOutbound\n'
            '公用配置文件 设置:\n状态 启用\n防火墙策略 BlockInboundAlways,AllowOutbound\n'
        ).encode('utf-8')
        with mock.patch.object(lan_share.subprocess, 'run', return_value=mock.Mock(returncode=0, stdout=cn_fw_bytes)):
            self.assertEqual(lan_share.blocked_all_profiles(), ['Public'])

        cmd_pub = lan_share._build_firewall_elevated_cmd('C:\\python.exe', 18699, ['Public', 'Domain'])
        self.assertIn('set publicprofile firewallpolicy blockinbound,allowoutbound', cmd_pub)
        self.assertNotIn('domainprofile', cmd_pub)
        self.assertNotIn('privateprofile', cmd_pub)

        # 3. 端到端启动、口令鉴权、流式上传（中文路径）、Range 下载与关闭释放
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '快传目录'
            base.mkdir()
            share_file = base / '电脑原图.png'
            share_bytes = b'\x89PNG\r\n\x1a\n0123456789ABCDEF'
            share_file.write_bytes(share_bytes)

            mgr = lan_share.LanShareManager(timeout_seconds=300)
            with mock.patch.object(lan_share, 'SHARE_OUT_DIR', base), \
                 mock.patch.object(lan_share, 'list_lan_ips', return_value=[{'ip': '127.0.0.1', 'adapter': 'Test', 'virtual': False, 'primary': True, 'label': '127.0.0.1'}]):
                st = mgr.start(port_start=18780)
                port = st['port']
                tok = st['token']
                try:
                    # 缺少或错误口令必须全部 403
                    for bad_url in (f'http://127.0.0.1:{port}/', f'http://127.0.0.1:{port}/api/state?k=wrong'):
                        with self.assertRaises(HTTPError) as ctx_403:
                            urlopen(bad_url, timeout=3)
                        self.assertEqual(ctx_403.exception.code, 403)

                    # 携带正确口令访问手机网页，应返回 HTML 并注入 token + CSP
                    with urlopen(f'http://127.0.0.1:{port}/?k={tok}', timeout=3) as pg:
                        self.assertEqual(pg.status, 200)
                        self.assertIn('Content-Security-Policy', pg.headers)
                        body_html = pg.read().decode('utf-8')
                        self.assertIn(tok, body_html)

                    # 电脑分享文件 & 手机 Range 下载（支持中文文件名）
                    st2 = mgr.add_shared_files([str(share_file)])
                    fid = st2['shared_files'][0]['id']
                    dl_req = Request(
                        f'http://127.0.0.1:{port}/dl/{fid}?k={tok}',
                        headers={'Range': 'bytes=0-7'},
                    )
                    with urlopen(dl_req, timeout=3) as dl_resp:
                        self.assertEqual(dl_resp.status, 206)
                        self.assertEqual(dl_resp.read(), share_bytes[:8])

                    # 手机流式上传文件给电脑（含中文文件名）
                    up_payload = '来自手机的高清文案与二进制数据 12345'.encode('utf-8')
                    conn = http.client.HTTPConnection('127.0.0.1', port, timeout=3)
                    try:
                        conn.request(
                            'POST', f"/api/upload?k={tok}&name={quote('手机拍的_测试.txt')}",
                            body=up_payload,
                            headers={'Content-Length': str(len(up_payload))},
                        )
                        up_res = json.loads(conn.getresponse().read().decode('utf-8'))
                        self.assertTrue(up_res['ok'])
                        saved_p = Path(up_res['file']['path'])
                        self.assertTrue(saved_p.exists())
                        self.assertEqual(saved_p.read_bytes(), up_payload)

                        # 双向文字消息（手机发、电脑发、空串拒收）
                        conn.request(
                            'POST', f'/api/text?k={tok}',
                            body=json.dumps({'text': 'https://example.com/hello'}).encode('utf-8'),
                            headers={'Content-Type': 'application/json'},
                        )
                        t_res = json.loads(conn.getresponse().read().decode('utf-8'))
                        self.assertEqual(t_res['message']['sender'], 'phone')
                    finally:
                        conn.close()

                    mgr.add_message('pc', '电脑发去的文字')
                    snap = mgr.phone_snapshot()
                    self.assertEqual(len(snap['messages']), 2)
                    self.assertEqual(len(snap['received_files']), 1)
                    # 手机快照绝不能泄露电脑本机路径
                    self.assertNotIn('path', snap['shared_files'][0])
                    self.assertNotIn('path', snap['received_files'][0])
                finally:
                    mgr.stop()
                    self.assertFalse(mgr.status(refresh_ips=False)['active'])

    def test_extract_archive_zip_tar_7z_security_and_http_api(self):
        """验证安全一键解压：GBK ZIP 中文防乱码、Zip Slip/符号链接拦截、TAR.GZ / 7z 解压与 /api/file/extract 权限隔离。"""
        import io
        import json
        import shutil
        import subprocess
        import tarfile
        import threading
        from urllib.error import HTTPError
        from urllib.request import ProxyHandler, Request, build_opener
        import server
        urlopen = build_opener(ProxyHandler({})).open

        root = Path(__file__).resolve().parent.parent
        html = (root / 'web' / 'index.html').read_text(encoding='utf-8')
        js = (root / 'web' / 'app.js').read_text(encoding='utf-8')
        for eid in ('extract-drop', 'btn-extract-pick', 'btn-extract-run', 'extract-result', 'share-rx-extract-out'):
            self.assertIn(f'id="{eid}"', html)
        self.assertIn('/api/file/extract', js)
        self.assertIn('js-rx-extract', js)

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp) / '解压测试目录'
            base.mkdir()
            out_root = base / '输出根'
            out_root.mkdir()

            # 1. 不存在的文件与不支持的扩展名必须明确报错
            with self.assertRaises(FileNotFoundError):
                tools_files.extract_archive(str(base / '缺失.zip'), out_dir=out_root)
            bad_txt = base / '说明.txt'
            bad_txt.write_text('hello', encoding='utf-8')
            with self.assertRaises(ValueError):
                tools_files.extract_archive(str(bad_txt), out_dir=out_root)

            # 2. 旧版 GBK 编码 ZIP + Zip Slip 越权条目，需自动还原中文且不得逃逸出目标目录
            gbk_zip = base / '中文资料.zip'
            gbk_bytes = '文档目录/测试报告.txt'.encode('gb18030')

            class RawZipInfo(zipfile.ZipInfo):
                def _encodeFilenameFlags(self):
                    return gbk_bytes, 0

            with zipfile.ZipFile(gbk_zip, 'w') as zf:
                zf.writestr(RawZipInfo('placeholder.txt'), '你好世界 UTF-8'.encode('utf-8'))
                zf.writestr('../../outside_evil.txt', b'safe-inside')

            res_zip = tools_files.extract_archive(str(gbk_zip), out_dir=out_root)
            dest_zip = Path(res_zip['path'])
            self.assertTrue(dest_zip.is_dir())
            self.assertEqual(res_zip['files_count'], 2)
            self.assertGreaterEqual(res_zip['fixed_names'], 1)
            self.assertTrue((dest_zip / '文档目录' / '测试报告.txt').is_file())
            self.assertFalse((out_root / 'outside_evil.txt').exists())
            self.assertFalse((base / 'outside_evil.txt').exists())

            # 3. tar.gz（中文路径 + 符号链接跳过 + .. 路径剥离）
            tgz = base / '归档包.tar.gz'
            with tarfile.open(tgz, 'w:gz') as tf:
                payload = '压缩包文本内容'.encode('utf-8')
                ti = tarfile.TarInfo('中文子文件夹/日志.txt')
                ti.size = len(payload)
                tf.addfile(ti, io.BytesIO(payload))
                sym = tarfile.TarInfo('恶意软链.txt')
                sym.type = tarfile.SYMTYPE
                sym.linkname = 'C:/Windows/win.ini'
                tf.addfile(sym)

            res_tgz = tools_files.extract_archive(str(tgz), out_dir=out_root)
            dest_tgz = Path(res_tgz['path'])
            self.assertEqual(res_tgz['files_count'], 1)
            self.assertTrue((dest_tgz / '中文子文件夹' / '日志.txt').is_file())
            self.assertFalse((dest_tgz / '恶意软链.txt').exists())

            # 4. Windows 内置 bsdtar 解压 .7z
            tar_bin = shutil.which('tar')
            if tar_bin:
                src_sub = base / '7z源文件'
                src_sub.mkdir()
                (src_sub / '样本.txt').write_text('7z中文内容', encoding='utf-8')
                seven_z = base / '测试文档.7z'
                subprocess.run([tar_bin, '-a', '-cf', str(seven_z), '-C', str(src_sub), '样本.txt'], check=True)
                res_7z = tools_files.extract_archive(str(seven_z), out_dir=out_root)
                self.assertEqual(res_7z['files_count'], 1)
                self.assertEqual((Path(res_7z['path']) / '样本.txt').read_text(encoding='utf-8'), '7z中文内容')

            # 5. HTTP /api/file/extract 权限隔离与端到端调用
            httpd, port = server.create_server(18820)
            tok = httpd.api_token
            t = threading.Thread(target=httpd.serve_forever, daemon=True)
            t.start()
            try:
                # 未授权路径必须 403
                req_403 = Request(
                    f'http://127.0.0.1:{port}/api/file/extract',
                    data=json.dumps({'path': str(gbk_zip)}).encode('utf-8'),
                    headers={'Content-Type': 'application/json', 'X-Toolbox-Token': tok},
                )
                with self.assertRaises(HTTPError) as ctx_403:
                    urlopen(req_403, timeout=5)
                self.assertEqual(ctx_403.exception.code, 403)

                # 授权后成功解压到临时输出目录
                httpd.allowed_paths.add(str(gbk_zip.resolve()).lower())
                with mock.patch.object(tools_files, 'OUTPUT_DIR', out_root):
                    req_ok = Request(
                        f'http://127.0.0.1:{port}/api/file/extract',
                        data=json.dumps({'path': str(gbk_zip), 'source_encoding': 'auto'}).encode('utf-8'),
                        headers={'Content-Type': 'application/json', 'X-Toolbox-Token': tok},
                    )
                    with urlopen(req_ok, timeout=8) as resp:
                        self.assertEqual(resp.status, 200)
                        api_res = json.loads(resp.read().decode('utf-8'))
                        self.assertEqual(api_res['files_count'], 2)
                        self.assertTrue(Path(api_res['path']).is_dir())
            finally:
                httpd.shutdown()
                httpd.server_close()


if __name__ == '__main__':
    unittest.main()

// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../models/models.dart';

class AccountTab extends StatelessWidget {
  final BotSnapshot snapshot;
  final UserConfig userConfig;
  final bool savingConfig;
  final ThemeMode themeMode;
  final ValueChanged<ThemeMode> onThemeChange;
  final ValueChanged<UserConfig> onUpdateConfig;
  final VoidCallback onSignOut;
  final VoidCallback onResetServer;

  const AccountTab({
    super.key,
    required this.snapshot,
    required this.userConfig,
    required this.savingConfig,
    required this.themeMode,
    required this.onThemeChange,
    required this.onUpdateConfig,
    required this.onSignOut,
    required this.onResetServer,
  });

  static const _dayChips = <(int, String)>[
    (2, 'T2'),
    (3, 'T3'),
    (4, 'T4'),
    (5, 'T5'),
    (6, 'T6'),
    (7, 'T7'),
    (8, 'CN'),
  ];

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    return ListView(
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 24),
      children: [
        Card(
          elevation: 0,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: cs.outlineVariant),
          ),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('Sức khỏe Bot', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold)),
                const SizedBox(height: 10),
                _statusRow('Phiên cổng Đoàn IUH', snapshot.sessionOk ? '🟢 Đang hoạt động' : '🔴 Hết hạn / Lỗi'),
                _statusRow('Nguồn lịch học', snapshot.scheduleSource),
                _statusRow('Số sự kiện đang theo dõi', '${snapshot.events.length}'),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        Card(
          elevation: 0,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: cs.outlineVariant),
          ),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        'Cấu hình tự động đăng ký (2 chiều)',
                        style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold),
                      ),
                    ),
                    if (savingConfig)
                      const SizedBox(height: 16, width: 16, child: CircularProgressIndicator(strokeWidth: 2)),
                  ],
                ),
                const SizedBox(height: 4),
                Text(
                  'Chỉ tự động đăng ký khi sự kiện ĐRL đang mở, nằm ngoài lịch học và rơi vào các thứ bạn chọn bên dưới.',
                  style: TextStyle(fontSize: 12, color: cs.onSurfaceVariant),
                ),
                const SizedBox(height: 8),
                SwitchListTile(
                  contentPadding: EdgeInsets.zero,
                  title: const Text('Bật tự động đăng ký'),
                  subtitle: Text(userConfig.autoRegisterEnabled ? 'Đang bật theo ngày đã chọn' : 'Đang tắt (chỉ đọc & cảnh báo)'),
                  value: userConfig.autoRegisterEnabled,
                  onChanged: (val) => onUpdateConfig(userConfig.copyWith(autoRegisterEnabled: val)),
                ),
                const SizedBox(height: 6),
                const Text('Chọn thứ cho phép tự động đăng ký:', style: TextStyle(fontSize: 13, fontWeight: FontWeight.w500)),
                const SizedBox(height: 8),
                Wrap(
                  spacing: 6,
                  runSpacing: 6,
                  children: [
                    for (final (day, label) in _dayChips)
                      FilterChip(
                        label: Text(label),
                        selected: userConfig.autoRegisterDays.contains(day),
                        onSelected: (selected) {
                          final next = List<int>.from(userConfig.autoRegisterDays);
                          if (selected && !next.contains(day)) next.add(day);
                          if (!selected) next.remove(day);
                          next.sort();
                          onUpdateConfig(userConfig.copyWith(autoRegisterDays: next));
                        },
                      ),
                  ],
                ),
                const SizedBox(height: 12),
                Row(
                  children: [
                    const Expanded(child: Text('Khoảng đệm trùng lịch (phút)')),
                    IconButton(
                      onPressed: userConfig.bufferMinutes >= 5
                          ? () => onUpdateConfig(userConfig.copyWith(bufferMinutes: userConfig.bufferMinutes - 5))
                          : null,
                      icon: const Icon(Icons.remove_circle_outline),
                    ),
                    Text('${userConfig.bufferMinutes}', style: const TextStyle(fontWeight: FontWeight.bold)),
                    IconButton(
                      onPressed: () => onUpdateConfig(userConfig.copyWith(bufferMinutes: userConfig.bufferMinutes + 5)),
                      icon: const Icon(Icons.add_circle_outline),
                    ),
                  ],
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 12),
        Card(
          elevation: 0,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(12),
            side: BorderSide(color: cs.outlineVariant),
          ),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('Giao diện', style: Theme.of(context).textTheme.titleMedium?.copyWith(fontWeight: FontWeight.bold)),
                const SizedBox(height: 10),
                SizedBox(
                  width: double.infinity,
                  child: SegmentedButton<ThemeMode>(
                    segments: const [
                      ButtonSegment(value: ThemeMode.system, label: Text('Hệ thống'), icon: Icon(Icons.brightness_auto, size: 16)),
                      ButtonSegment(value: ThemeMode.light, label: Text('Sáng'), icon: Icon(Icons.light_mode, size: 16)),
                      ButtonSegment(value: ThemeMode.dark, label: Text('Tối'), icon: Icon(Icons.dark_mode, size: 16)),
                    ],
                    selected: {themeMode},
                    onSelectionChanged: (sel) => onThemeChange(sel.first),
                  ),
                ),
              ],
            ),
          ),
        ),
        const SizedBox(height: 16),
        OutlinedButton.icon(
          onPressed: onSignOut,
          icon: const Icon(Icons.logout),
          label: const Text('Đăng xuất tài khoản'),
        ),
        const SizedBox(height: 8),
        TextButton.icon(
          onPressed: onResetServer,
          icon: const Icon(Icons.dns_outlined),
          label: const Text('Đổi máy chủ / Đặt lại cấu hình Supabase'),
        ),
      ],
    );
  }

  Widget _statusRow(String label, String value) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: [
          Text(label, style: const TextStyle(fontSize: 13)),
          Text(value, style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600)),
        ],
      ),
    );
  }
}

// ignore: deprecated_member_use
import 'package:flutter/material.dart';

class PreviewSwitcherBar extends StatelessWidget {
  final bool showLogin;
  final int currentTab;
  final ThemeMode themeMode;
  final ValueChanged<bool> onToggleLogin;
  final ValueChanged<int> onSelectTab;
  final ValueChanged<ThemeMode> onThemeChange;
  final VoidCallback onOpenSampleSheet;

  const PreviewSwitcherBar({
    super.key,
    required this.showLogin,
    required this.currentTab,
    required this.themeMode,
    required this.onToggleLogin,
    required this.onSelectTab,
    required this.onThemeChange,
    required this.onOpenSampleSheet,
  });

  @override
  Widget build(BuildContext context) {
    return Material(
      color: Theme.of(context).colorScheme.surfaceContainerHighest,
      child: SafeArea(
        bottom: false,
        child: SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
          child: Row(
            children: [
              const Text('UI Preview:', style: TextStyle(fontWeight: FontWeight.bold, fontSize: 12)),
              const SizedBox(width: 6),
              ChoiceChip(
                label: const Text('Login', style: TextStyle(fontSize: 11)),
                selected: showLogin,
                onSelected: (_) => onToggleLogin(true),
              ),
              const SizedBox(width: 4),
              ChoiceChip(
                label: const Text('Sự kiện', style: TextStyle(fontSize: 11)),
                selected: !showLogin && currentTab == 0,
                onSelected: (_) {
                  onToggleLogin(false);
                  onSelectTab(0);
                },
              ),
              const SizedBox(width: 4),
              ChoiceChip(
                label: const Text('Lịch tuần', style: TextStyle(fontSize: 11)),
                selected: !showLogin && currentTab == 1,
                onSelected: (_) {
                  onToggleLogin(false);
                  onSelectTab(1);
                },
              ),
              const SizedBox(width: 4),
              ChoiceChip(
                label: const Text('Bot & Config', style: TextStyle(fontSize: 11)),
                selected: !showLogin && currentTab == 2,
                onSelected: (_) {
                  onToggleLogin(false);
                  onSelectTab(2);
                },
              ),
              const SizedBox(width: 8),
              ActionChip(
                label: const Text('Sheet mẫu', style: TextStyle(fontSize: 11)),
                onPressed: onOpenSampleSheet,
              ),
              const SizedBox(width: 4),
              ActionChip(
                label: Text(
                  themeMode == ThemeMode.dark ? 'Dark' : themeMode == ThemeMode.light ? 'Light' : 'Auto',
                  style: const TextStyle(fontSize: 11),
                ),
                onPressed: () {
                  final next = themeMode == ThemeMode.system
                      ? ThemeMode.light
                      : themeMode == ThemeMode.light
                          ? ThemeMode.dark
                          : ThemeMode.system;
                  onThemeChange(next);
                },
              ),
            ],
          ),
        ),
      ),
    );
  }
}

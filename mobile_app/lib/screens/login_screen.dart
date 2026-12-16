// ignore: deprecated_member_use
import 'package:flutter/material.dart';
import '../services/app_service.dart';

class LoginScreen extends StatefulWidget {
  final AppService service;
  final VoidCallback onSuccess;
  const LoginScreen({super.key, required this.service, required this.onSuccess});

  @override
  State<LoginScreen> createState() => _LoginScreenState();
}

class _LoginScreenState extends State<LoginScreen> {
  final _emailCtrl = TextEditingController();
  final _passCtrl = TextEditingController();
  late final TextEditingController _urlCtrl;
  late final TextEditingController _keyCtrl;
  late bool _showServerConfig;
  bool _loading = false;
  String? _error;
  String? _serverMsg;

  @override
  void initState() {
    super.initState();
    _urlCtrl = TextEditingController(text: widget.service.activeUrl);
    _keyCtrl = TextEditingController(text: widget.service.activeAnonKey);
    _showServerConfig = !widget.service.isLiveConfigured && !AppService.uiPreview;
  }

  @override
  void dispose() {
    _emailCtrl.dispose();
    _passCtrl.dispose();
    _urlCtrl.dispose();
    _keyCtrl.dispose();
    super.dispose();
  }

  Future<void> _saveServer() async {
    setState(() {
      _loading = true;
      _error = null;
      _serverMsg = null;
    });
    try {
      await widget.service.saveServerConfig(_urlCtrl.text, _keyCtrl.text);
      if (mounted) {
        setState(() {
          _serverMsg = 'Đã lưu cấu hình máy chủ Supabase.';
          _showServerConfig = false;
        });
      }
    } catch (e) {
      if (mounted) setState(() => _error = 'Lỗi cấu hình: $e');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _resetServer() async {
    setState(() {
      _loading = true;
      _error = null;
      _serverMsg = null;
    });
    try {
      await widget.service.resetServerConfig();
      if (mounted) {
        _urlCtrl.text = widget.service.activeUrl;
        _keyCtrl.text = widget.service.activeAnonKey;
        setState(() {
          _serverMsg = 'Đã đặt lại cấu hình máy chủ.';
          _showServerConfig = !widget.service.isLiveConfigured;
        });
      }
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  Future<void> _submit() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      if (AppService.uiPreview) {
        await Future.delayed(const Duration(milliseconds: 200));
        widget.onSuccess();
        return;
      }
      await widget.service.signIn(_emailCtrl.text, _passCtrl.text);
      widget.onSuccess();
    } catch (e) {
      setState(() => _error = 'Đăng nhập thất bại: $e');
    } finally {
      if (mounted) setState(() => _loading = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final cs = Theme.of(context).colorScheme;
    final canLogin = AppService.uiPreview || widget.service.isLiveConfigured;

    return Scaffold(
      body: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 420),
            child: Card(
              elevation: 0,
              shape: RoundedRectangleBorder(
                borderRadius: BorderRadius.circular(16),
                side: BorderSide(color: cs.outlineVariant),
              ),
              child: Padding(
                padding: const EdgeInsets.all(24),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Icon(Icons.school_rounded, size: 48, color: cs.primary),
                    const SizedBox(height: 12),
                    Text(
                      'IUH ĐRL',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.headlineSmall?.copyWith(fontWeight: FontWeight.bold),
                    ),
                    const SizedBox(height: 4),
                    Text(
                      'Đăng nhập tài khoản Supabase cá nhân',
                      textAlign: TextAlign.center,
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                    const SizedBox(height: 16),
                    if (!canLogin)
                      Container(
                        margin: const EdgeInsets.only(bottom: 12),
                        padding: const EdgeInsets.all(10),
                        decoration: BoxDecoration(
                          color: Colors.amber.withValues(alpha: 0.14),
                          borderRadius: BorderRadius.circular(10),
                          border: Border.all(color: Colors.amber.shade400),
                        ),
                        child: const Text(
                          'Chưa cấu hình máy chủ Supabase. Vui lòng nhập SUPABASE_URL và SUPABASE_ANON_KEY bên dưới trước khi đăng nhập.',
                          style: TextStyle(fontSize: 12),
                        ),
                      ),
                    TextButton.icon(
                      onPressed: () => setState(() => _showServerConfig = !_showServerConfig),
                      icon: const Icon(Icons.dns_outlined, size: 18),
                      label: Text(_showServerConfig ? 'Ẩn cấu hình máy chủ' : 'Cấu hình máy chủ'),
                    ),
                    if (_showServerConfig) ...[
                      const SizedBox(height: 6),
                      TextField(
                        controller: _urlCtrl,
                        keyboardType: TextInputType.url,
                        decoration: const InputDecoration(
                          labelText: 'SUPABASE_URL',
                          hintText: 'https://xxxx.supabase.co',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 10),
                      TextField(
                        controller: _keyCtrl,
                        decoration: const InputDecoration(
                          labelText: 'SUPABASE_ANON_KEY',
                          border: OutlineInputBorder(),
                        ),
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Expanded(
                            child: FilledButton.tonal(
                              onPressed: _loading ? null : _saveServer,
                              child: const Text('Lưu cấu hình'),
                            ),
                          ),
                          const SizedBox(width: 8),
                          OutlinedButton(
                            onPressed: _loading ? null : _resetServer,
                            child: const Text('Đặt lại'),
                          ),
                        ],
                      ),
                      const SizedBox(height: 12),
                    ],
                    if (_serverMsg != null) ...[
                      Text(_serverMsg!, style: TextStyle(color: Colors.green.shade700, fontSize: 12)),
                      const SizedBox(height: 10),
                    ],
                    TextField(
                      controller: _emailCtrl,
                      keyboardType: TextInputType.emailAddress,
                      decoration: const InputDecoration(
                        labelText: 'Email Supabase',
                        border: OutlineInputBorder(),
                        prefixIcon: Icon(Icons.email_outlined),
                      ),
                    ),
                    const SizedBox(height: 12),
                    TextField(
                      controller: _passCtrl,
                      obscureText: true,
                      decoration: const InputDecoration(
                        labelText: 'Mật khẩu',
                        border: OutlineInputBorder(),
                        prefixIcon: Icon(Icons.lock_outline),
                      ),
                    ),
                    if (_error != null) ...[
                      const SizedBox(height: 10),
                      Text(_error!, style: TextStyle(color: cs.error, fontSize: 12)),
                    ],
                    const SizedBox(height: 16),
                    FilledButton(
                      onPressed: (_loading || !canLogin) ? null : _submit,
                      child: _loading
                          ? const SizedBox(height: 18, width: 18, child: CircularProgressIndicator(strokeWidth: 2))
                          : const Text('Đăng nhập'),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

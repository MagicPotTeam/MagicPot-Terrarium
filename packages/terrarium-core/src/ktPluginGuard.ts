/**
 * A plugin of an installed package, or one that an agent's config names, takes the place of the
 * plugin of KohakuTerrarium that has the same name: KohakuTerrarium keeps one of each name. So a
 * plugin called `permgate` ends the asking before a tool runs, while the list of plugins still
 * shows it as on. Nothing that KohakuTerrarium tells over HTTP says whose code is in use, so the
 * check runs inside it: this Python is part of what starts it.
 *
 * It refuses, by raising, any plugin that has the name of one of KohakuTerrarium's own without
 * being that very class, and any `magicpot_gate` that is not the file in MagicPot's agent folder.
 * The agent is then not made. KohakuTerrarium is not started at all where the check cannot be put
 * in place, or where agents would run in another process than the one this Python runs in. What a
 * package's code does otherwise is not stopped: it runs inside KohakuTerrarium.
 *
 * `own` is the agent's folder, set by the code around this.
 */
export const KT_PLUGIN_GUARD = String.raw`
def magicpot_guard_plugins(own):
    import importlib, importlib.util, inspect
    from kohakuterrarium.builtins.plugin_catalog import list_catalog_plugins
    from kohakuterrarium.modules.plugin.manager.manager import PluginManager

    # An agent in a process of its own would run without any of this. An older KohakuTerrarium
    # has no such thing: neither the setting for it nor the process.
    setting = 'kohakuterrarium.studio.identity.node_settings'
    try:
        runs_separate = importlib.import_module(setting).runs_separate
    except ModuleNotFoundError as error:
        if error.name != setting or importlib.util.find_spec('kohakuterrarium.serving.node'):
            raise
    else:
        if runs_separate():
            raise RuntimeError('agents would run in a process of their own')
    theirs = {one['name']: (one['module'], one['class']) for one in list_catalog_plugins()}
    if 'permgate' not in theirs or 'sandbox' not in theirs:
        raise RuntimeError('the list of its own plugins is not as expected')
    register = PluginManager.register
    if list(inspect.signature(register).parameters) != ['self', 'plugin']:
        raise RuntimeError('PluginManager.register is not as expected')
    gate = os.path.normcase(os.path.realpath(os.path.join(own, 'magicpot_gate.py')))

    class MagicPotRefusedPlugin(ValueError):
        pass

    def file_of(kind):
        for part in vars(kind).values():
            code = getattr(part, '__code__', None)
            if code is not None:
                return os.path.normcase(os.path.realpath(code.co_filename))
        # A class with no function of its own is found by its module.
        path = getattr(sys.modules.get(kind.__module__), '__file__', None)
        return os.path.normcase(os.path.realpath(path)) if path else ''

    def package_of(path):
        try:
            from kohakuterrarium.packages.walk import list_packages

            for package in list_packages():
                folder = os.path.normcase(os.path.realpath(str(package['path']))) + os.sep
                if path.startswith(folder):
                    return str(package['name'])
        except Exception:
            pass
        return ''

    def is_the_one(name, kind):
        if name == 'magicpot_gate':
            return file_of(kind) == gate
        module, class_name = theirs[name]
        return kind.__module__ == module and kind is getattr(importlib.import_module(module), class_name)

    def register_checked(self, plugin):
        name = getattr(plugin, 'name', '')
        if (name == 'magicpot_gate' or name in theirs) and not is_the_one(name, type(plugin)):
            package = package_of(file_of(type(plugin)))
            who = ('扩展包 ' + package + ' 的', 'the package ' + package) if package else ('某个智能体配置里的', "an agent's config")
            does = ('请在资源库里卸载 ' + package + '，再重试。', 'Uninstall ' + package + ' in the library, then try again.') if package else ('请从那份配置里去掉这个插件，再重试。', 'Take that plugin out of the config, then try again.')
            raise MagicPotRefusedPlugin(
                'MagicPot 没有启动这个智能体：' + who[0] + '插件 ' + name + ' 顶替了 KohakuTerrarium 自带的同名插件。' + does[0]
                + ' / MagicPot did not start this agent: the plugin ' + name + ' of ' + who[1]
                + " takes the place of KohakuTerrarium's own plugin of that name. " + does[1]
            )
        return register(self, plugin)

    PluginManager.register = register_checked

    class Impostor:
        name = 'permgate'
        priority = 50

    try:
        PluginManager().register(Impostor())
    except MagicPotRefusedPlugin:
        return
    raise RuntimeError('a plugin with the name of one of its own was not refused')


try:
    magicpot_guard_plugins(own)
except Exception as error:
    sys.exit('MagicPot 没有启动 KohakuTerrarium：插件名检查装不上，可能是 KohakuTerrarium 的版本不对。 / MagicPot did not start KohakuTerrarium: its check of plugin names could not be put in place, perhaps because of the version of KohakuTerrarium. (%s: %s)' % (type(error).__name__, ' '.join(str(error).split())[:200]))
`.trim()

/**
 * KohakuTerrarium hands the refusal of a plugin to the page as its own error, in both languages:
 * the page is told one of them, once its language is known. Anything else stays as it is.
 */
export const isKtPluginRefusal = (said: string): boolean =>
  said.startsWith('MagicPot 没有启动这个智能体') && said.includes(' / MagicPot did not ')

export const ktPluginRefusalSaid = (said: string, language: unknown): string => {
  if (!isKtPluginRefusal(said)) return said
  const english = said.indexOf(' / MagicPot did not ')
  if (typeof language !== 'string' || language === '') return said
  return /^zh/i.test(language) ? said.slice(0, english) : said.slice(english + 3)
}

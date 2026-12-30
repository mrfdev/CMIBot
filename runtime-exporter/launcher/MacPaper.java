package dev.mrf.lookup;

import java.net.URL;
import java.net.URLClassLoader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.Properties;
import java.util.jar.JarFile;

/** Local Paper 26.3 test runner for macOS 27 while the bundled OSHI lacks its name. */
public final class MacPaper {
    private static final String VERSIONS = "oshi.macos.versions.properties";
    private static String serverMain;

    public static void main(String[] args) throws Exception {
        // Keep Paperclip in charge of verifying and loading its own server and libraries.
        Path paper = Path.of(args[0]);
        String paperclipMain;
        try (JarFile jar = new JarFile(paper.toFile())) {
            paperclipMain = jar.getManifest().getMainAttributes().getValue("Main-Class");
            try (var in = jar.getInputStream(jar.getJarEntry("META-INF/main-class"))) {
                serverMain = new String(in.readAllBytes(), StandardCharsets.UTF_8).trim();
            }
        }
        // Paperclip starts a separate thread. Its loader must remain open after main returns.
        var paperclip = new URLClassLoader(new URL[]{paper.toUri().toURL()}, MacPaper.class.getClassLoader());
        System.setProperty("bundlerMainClass", Server.class.getName());
        launch(paperclip, paperclipMain, Arrays.copyOfRange(args, 1, args.length));
    }

    private static void launch(ClassLoader loader, String name, String[] args) throws Exception {
        Class.forName(name, true, loader).getMethod("main", String[].class).invoke(null, (Object) args);
    }

    public static final class Server {
        public static void main(String[] args) throws Exception {
            System.clearProperty("bundlerMainClass");
            var thread = Thread.currentThread();
            var loader = thread.getContextClassLoader();
            if (System.getProperty("os.name").startsWith("Mac") && System.getProperty("os.version").startsWith("27.")) {
                var names = new Properties();
                try (var in = loader.getResourceAsStream(VERSIONS)) {
                    if (in != null) names.load(in);
                }
                if (!names.isEmpty() && !names.containsKey("27")) {
                    names.setProperty("27", "Golden Gate");
                    var file = Files.createTempFile("paper-mac-", ".properties");
                    file.toFile().deleteOnExit();
                    try (var out = Files.newOutputStream(file)) {
                        names.store(out, null);
                    }
                    URL table = file.toUri().toURL();
                    // OSHI warns on duplicate tables. Delegate every other resource and class unchanged.
                    thread.setContextClassLoader(new ClassLoader(loader) {
                        @Override
                        public Enumeration<URL> getResources(String name) throws java.io.IOException {
                            return VERSIONS.equals(name) ? Collections.enumeration(Collections.singleton(table))
                                    : super.getResources(name);
                        }
                    });
                    System.out.println("[smoke] Added missing OSHI mapping for macOS 27 Golden Gate.");
                }
            }
            launch(loader, serverMain, args);
        }
    }
}
